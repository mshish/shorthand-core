import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ClaudeAgentClient } from "../src/agent/client.js";
import { CodexAgentClient } from "../src/agent/codex-client.js";
import { AppUnavailableError } from "../src/app/client.js";
import type { AppClientLike } from "../src/app/client.js";
import type { PassOutcome } from "../src/agent/runner.js";
import { DEFAULT_CONFIG, requestSocketDiscoveryPath } from "../src/config.js";
import { defaultEditorialGuidance } from "../src/agent/contract.js";
import { SidecarWriter } from "../src/note/sidecar.js";
import { FakeAppClient } from "./fixtures/fake-app-client.js";

/**
 * The provider factories are stubbed so a CLI test can see what `selectAgent` handed the
 * LLM backend — specifically the app-backed `fetch`, which is otherwise sealed inside the
 * model the factory returns. Calling that captured fetch against a `FakeAppClient` is the
 * only way to observe the credential slot the CLI built, and the slot is the wire contract:
 * a wrong `provider` or `origin` is an `origin_mismatch` on every real request.
 *
 * Only `@ai-sdk/*` is replaced. Everything else the CLI touches — the Claude and Codex
 * clients, the runner, the sidecar — is the real module.
 */
type ProviderOptions = Record<string, unknown>;
const providerCalls: ProviderOptions[] = [];

function fakeProviderFactory() {
  return (options: ProviderOptions = {}) => {
    providerCalls.push(options);
    return (modelId: string) => ({ __model: modelId });
  };
}

mock.module("@ai-sdk/openai", () => ({ createOpenAI: fakeProviderFactory() }));
mock.module("@ai-sdk/anthropic", () => ({ createAnthropic: fakeProviderFactory() }));
mock.module("@ai-sdk/openai-compatible", () => ({ createOpenAICompatible: fakeProviderFactory() }));
mock.module("ai-sdk-ollama", () => ({ createOllama: fakeProviderFactory() }));

// Imported after the mocks are registered, for the reason test/llm-client.test.ts documents:
// these modules read the provider factories at call time through live bindings, so the
// registration has to happen before the module graph that reaches them is evaluated.
const { acpLaunchFromArgs, claudeClientOptions, codexClientOptions, createEnhanceRunner, runCli, runFinalEnhancementWithRetries, selectAgent } = await import("../bin/shorthand-notes.js");
const { AcpAgentClient } = await import("../src/agent/acp-client.js");
const { LlmAgentClient } = await import("../src/agent/llm-client.js");

const scratchDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

// The codex-backend tests below construct a CodexAgentClient through selectAgent and never
// call query() today, so CODEX_HOME is never actually read — safe by accident, not by design.
// Guarded anyway, the same way test/codex-client.test.ts guards its whole file: a future test
// that does add a query() call must not be able to hardlink this machine's real ~/.codex
// credentials into a leaked temp dir just because this file forgot to isolate the environment.
let originalCliCodexHome: string | undefined;
let emptyCliCodexHome: string;
const cliCodexClients: CodexAgentClient[] = [];
beforeAll(async () => {
  originalCliCodexHome = process.env.CODEX_HOME;
  emptyCliCodexHome = await mkdtemp(join(tmpdir(), "shorthand-codex-cli-ambient-"));
  process.env.CODEX_HOME = emptyCliCodexHome;
});
afterAll(async () => {
  await Promise.all(cliCodexClients.splice(0).map((client) => client.dispose()));
  if (originalCliCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCliCodexHome;
  await rm(emptyCliCodexHome, { recursive: true, force: true });
});

describe("shorthand-notes CLI", () => {
  test("final enhancement retries requeued and timed-out outcomes with backoff", async () => {
    const outcomes: PassOutcome[] = [
      { status: "requeued", reason: "busy" },
      { status: "timed-out" },
      { status: "completed", tier: "link", sections: [], written: true, meetingStatus: { ended: false, reason: "" } },
    ];
    const delays: number[] = [];
    const outcome = await runFinalEnhancementWithRetries(
      { enhanceNow: async () => outcomes.shift()! },
      async (milliseconds) => { delays.push(milliseconds); },
    );
    expect(outcome.status).toBe("completed");
    expect(delays).toEqual([200, 500]);
  });

  test("final enhancement prefers the target's own retryAfterMs over the fixed ladder", async () => {
    const outcomes: PassOutcome[] = [
      { status: "requeued", reason: "busy", retryAfterMs: 1_500 },
      { status: "requeued", reason: "busy" },
      { status: "completed", tier: "link", sections: [], written: true, meetingStatus: { ended: false, reason: "" } },
    ];
    const delays: number[] = [];
    const outcome = await runFinalEnhancementWithRetries(
      { enhanceNow: async () => outcomes.shift()! },
      async (milliseconds) => { delays.push(milliseconds); },
    );
    expect(outcome.status).toBe("completed");
    // First delay is the target's Retry-After; the second falls back to the ladder.
    expect(delays).toEqual([1_500, 500]);
  });

  test("final enhancement returns the third failure for a non-zero capture exit", async () => {
    let calls = 0;
    const outcome = await runFinalEnhancementWithRetries(
      { enhanceNow: async () => { calls += 1; return { status: "requeued", reason: "stale" }; } },
      async () => {},
    );
    expect(outcome).toEqual({ status: "requeued", reason: "stale" });
    expect(calls).toBe(3);
  });

  test("enhance dry-run uses an executable agent stub and does not write the note", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-enhance-stub-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const transcript = join(vault, "transcript.md");
    const original = "<!-- shorthand:notes -->\n- mine\n<!-- shorthand:ai:start -->\n## Summary\nOld\n<!-- shorthand:ai:end -->";
    await writeFile(note, original, "utf8");
    await writeFile(transcript, "me: offline transcript", "utf8");
    const result = await run(join(process.cwd(), "bin", "shorthand-notes.ts"), [
      "enhance", "--vault", vault, "--note", "meeting.md", "--transcript", "transcript.md",
      "--tier", "tick", "--dry-run", "--agent-stub", join(process.cwd(), "test", "fixtures", "fake-agent.mjs"),
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ heading: "Stub summary", markdown: "Offline result" }]);
    expect(await readFile(note, "utf8")).toBe(original);
  });

  test("capture --enhance keeps capturing and runs the final link pass through the offline stub", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-capture-enhance-test-"));
    scratchDirectories.push(vault);
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    expect((await run(entry, [
      "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
    ])).code).toBe(0);
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
    const agentStub = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
    const result = await run(entry, [
      "capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture,
      "--no-reconnect", "--enhance", "--agent-stub", agentStub,
    ]);
    expect(result.code).toBe(0);
    expect(await readFile(join(vault, "transcript.md"), "utf8")).toContain("# Shorthand Transcript");
    expect(await readFile(join(vault, "meeting.md"), "utf8")).toContain("## Stub summary\nOffline result");
  }, 10_000);

  test("runs capture with an explicit fake stream and links a pre-existing note without changing its content", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-smoke-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const sidecar = join(vault, "transcript.md");
    const originalNote = "# Meeting\n\nUser-owned notes.\n";
    await writeFile(note, originalNote, "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
    const result = await run(entry, [
      "capture",
      "--vault", vault,
      "--note", "meeting.md",
      "--sidecar", "transcript.md",
      "--fake-stream", fixture,
      "--no-reconnect",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Sidecar written: ${sidecar}`);
    const linkedNote = await readFile(note, "utf8");
    expect(linkedNote).toStartWith('---\nshorthand-transcript: "[[transcript]]"\n---\n');
    expect(linkedNote.slice(linkedNote.indexOf(originalNote))).toBe(originalNote);
    expect(await readFile(sidecar, "utf8")).toContain("# Shorthand Transcript");
  }, 10_000);

  test("capture --exit-after-session ends after the first recording on a stream that stays open", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-exit-after-session-test-"));
    scratchDirectories.push(vault);
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    expect((await run(entry, [
      "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
    ])).code).toBe(0);
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream-single-session.mjs");
    const result = await run(entry, [
      "capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture, "--exit-after-session",
    ]);
    expect(result.code).toBe(0);
    expect(await readFile(join(vault, "transcript.md"), "utf8")).toContain("Kickoff notes.");
  }, 10_000);

  test("capture --exit-after-session stops when no recording is in progress", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-exit-after-session-idle-test-"));
    scratchDirectories.push(vault);
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    expect((await run(entry, [
      "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
    ])).code).toBe(0);
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream-idle.mjs");
    const result = await run(entry, [
      "capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture, "--exit-after-session",
    ]);
    // Not 0: a host would report notes as saved for a recording that has none.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No recording is in progress");
    expect(result.stderr.trimEnd()).toEndWith("so it has no notes.");
  }, 10_000);

  test("init-note creates a linked scaffold without overwriting an existing note", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-init-test-"));
    scratchDirectories.push(vault);
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const args = [
      "init-note",
      "--vault", vault,
      "--note", "Meetings/standup.md",
      "--title", "Weekly Standup",
      "--sidecar", "Meetings/Transcripts/standup.md",
    ];
    const first = await run(entry, args);
    expect(first.code).toBe(0);
    const note = join(vault, "Meetings", "standup.md");
    const content = await readFile(note, "utf8");
    expect(content).toContain('shorthand-transcript: "[[Meetings/Transcripts/standup]]"');
    expect(content).toContain("# Weekly Standup\n\n<!-- shorthand:notes -->");
    expect(content).toContain("<!-- shorthand:ai:start -->\n## Summary");
    const second = await run(entry, args);
    expect(second.code).toBe(1);
    expect(await readFile(note, "utf8")).toBe(content);
  });

  test("set-sections writes through the block writer and preserves user bytes", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-set-sections-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const json = join(vault, "sections.json");
    const original = "user\tbytes  \r\n<!-- shorthand:ai:start -->\r\n## Old\r\n<!-- shorthand:ai:end -->tail";
    await writeFile(note, original, "utf8");
    await writeFile(json, JSON.stringify([{ heading: "Summary", markdown: "Done" }]), "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const result = await run(entry, ["set-sections", "--note", note, "--json", json, "--force"]);
    expect(result.code).toBe(0);
    expect(await readFile(note, "utf8")).toBe(
      "user\tbytes  \r\n<!-- shorthand:ai:start -->\r\n## Summary\r\nDone\r\n<!-- shorthand:ai:end -->tail",
    );
  });

  test("read-block supplies a hash and set-sections rejects a stale expected hash without writing", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-stale-hash-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const json = join(vault, "sections.json");
    const original = "before\n<!-- shorthand:ai:start -->\n## Old\n<!-- shorthand:ai:end -->\nafter";
    await writeFile(note, original, "utf8");
    await writeFile(json, JSON.stringify([{ heading: "Summary", markdown: "New" }]), "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");

    const read = await run(entry, ["read-block", "--vault", vault, "--note=meeting.md"]);
    expect(read.code).toBe(0);
    const snapshot = JSON.parse(read.stdout) as { body: string; sha256: string };
    expect(snapshot.body).toBe("\n## Old\n");
    expect(snapshot.sha256).toMatch(/^[a-f\d]{64}$/);

    const stale = await run(entry, [
      "set-sections", "--vault", vault, "--note", "meeting.md", "--json", json,
      "--expect-hash", "0".repeat(64),
    ]);
    expect(stale.code).toBe(3);
    expect(stale.stderr).toContain("AI block changed");
    expect(await readFile(note, "utf8")).toBe(original);
  });

  test("set-sections requires an expected hash unless force is explicit", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-force-gate-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const json = join(vault, "sections.json");
    const original = "<!-- shorthand:ai:start -->\n<!-- shorthand:ai:end -->";
    await writeFile(note, original, "utf8");
    await writeFile(json, "[]", "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const result = await run(entry, ["set-sections", "--note", note, "--json", json]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("requires --expect-hash");
    expect(await readFile(note, "utf8")).toBe(original);
  });

  test("rejects a missing known-flag value instead of silently using a default", async () => {
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const result = await run(entry, ["read-block", "--vault", "--note", "meeting.md"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--vault requires a value");
  });

  test("google-login is gone: it is an unknown command and the usage text does not offer it", async () => {
    // There is no --help flag — runCli dispatches on the first positional and falls
    // through to usage() for anything unrecognised — so an unknown command IS the way to
    // read the usage text. Asserting on the text as well as the exit code is what catches
    // a half-deletion that removes the dispatch arm but leaves the advertisement.
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const result = await run(entry, ["google-login"], withoutGoogleOAuthEnv());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Expected capture, enhance, init-note, read-block, set-sections, default-guidance, or models.");
    expect(result.stderr).not.toContain("google-login");
    expect(result.stderr).not.toContain("--client-id");
  });

  test("capture inserts only the transcript key in existing frontmatter", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-frontmatter-link-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const originalBody = "# Meeting\n\nUser text with\ttabs and café.\n";
    await writeFile(note, `---\nowner: human\n---\n${originalBody}`, "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
    const result = await run(entry, [
      "capture", "--vault", vault, "--note", "meeting.md", "--sidecar", "linked/transcript.md",
      "--fake-stream", fixture, "--no-reconnect",
    ]);
    expect(result.code).toBe(0);
    expect(await readFile(note, "utf8")).toBe(
      `---\nowner: human\nshorthand-transcript: "[[linked/transcript]]"\n---\n${originalBody}`,
    );
  }, 10_000);

  test("capture follows the scaffold's sidecar link while leaving the meeting note unchanged", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-linked-capture-test-"));
    scratchDirectories.push(vault);
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    expect((await run(entry, [
      "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "linked/transcript.md",
    ])).code).toBe(0);
    const note = join(vault, "meeting.md");
    const original = await readFile(note, "utf8");
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
    const capture = await run(entry, [
      "capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture, "--no-reconnect",
    ]);
    expect(capture.code).toBe(0);
    expect(await readFile(note, "utf8")).toBe(original);
    expect(await readFile(join(vault, "linked", "transcript.md"), "utf8")).toContain("# Shorthand Transcript");
  }, 10_000);

  test("enhance rejects an invalid --sink value", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-sink-invalid-test-"));
    scratchDirectories.push(vault);
    await writeFile(join(vault, "meeting.md"), "# Meeting\n", "utf8");
    await writeFile(join(vault, "transcript.md"), "me: hi", "utf8");
    const result = await run(join(process.cwd(), "bin", "shorthand-notes.ts"), [
      "enhance", "--vault", vault, "--note", "meeting.md", "--transcript", "transcript.md", "--sink", "notion",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--sink must be markdown, google or notecraft.");
  });

  test("capture --enhance rejects an invalid --sink value", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-capture-sink-invalid-test-"));
    scratchDirectories.push(vault);
    await writeFile(join(vault, "meeting.md"), "# Meeting\n", "utf8");
    const result = await run(join(process.cwd(), "bin", "shorthand-notes.ts"), [
      "capture", "--vault", vault, "--note", "meeting.md", "--enhance", "--sink", "notion",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--sink must be markdown, google or notecraft.");
  });

  test("enhance --sink google fails clearly, without naming any consumer app, when no Google credentials are configured", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-sink-google-nocreds-test-"));
    scratchDirectories.push(vault);
    const configDirectory = await mkdtemp(join(tmpdir(), ".cli-sink-google-config-"));
    scratchDirectories.push(configDirectory);
    await writeFile(join(vault, "meeting.md"), "# Meeting\n", "utf8");
    await writeFile(join(vault, "transcript.md"), "me: hi", "utf8");
    const result = await run(
      join(process.cwd(), "bin", "shorthand-notes.ts"),
      ["enhance", "--vault", vault, "--note", "meeting.md", "--transcript", "transcript.md", "--sink", "google"],
      withoutGoogleOAuthEnv({ APPDATA: configDirectory, XDG_CONFIG_HOME: configDirectory, HOME: configDirectory, USERPROFILE: configDirectory }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("connect your Google account");
    expect(result.stderr).not.toContain("shorthand-config");
  }, 10_000);

  test("capture --sink google fails before the recording stream starts when no Google credentials are configured", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-capture-sink-nocreds-test-"));
    scratchDirectories.push(vault);
    const configDirectory = await mkdtemp(join(tmpdir(), ".cli-capture-sink-config-"));
    scratchDirectories.push(configDirectory);
    await writeFile(join(vault, "meeting.md"), "# Meeting\n\nUser-owned notes.\n", "utf8");
    const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
    const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
    const result = await run(
      entry,
      ["capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture, "--no-reconnect", "--enhance", "--sink", "google"],
      withoutGoogleOAuthEnv({ APPDATA: configDirectory, XDG_CONFIG_HOME: configDirectory, HOME: configDirectory, USERPROFILE: configDirectory }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No Google credentials");
    expect(result.stdout).not.toContain("Sidecar written");
    await expect(readFile(join(vault, "transcript.md"), "utf8")).rejects.toThrow();
  }, 10_000);

  test("run() strips GOOGLE_OAUTH_CLIENT_ID/SECRET from any env it's given", async () => {
    // Retargeted, and deliberately weaker than the version it replaces. The original
    // probed `google-login`, which failed fast without a credential, so a leak showed up
    // as the command NOT failing — that is, as a browser opening. `google-login` was
    // deleted when core stopped performing consent, and no surviving command has that
    // shape, so this asserts the property directly instead: the two keys are absent from
    // the env run() hands to spawn. It proves the strip happens; it no longer proves that
    // nothing can open a consent window.
    //
    // Why the strip is load-bearing at all, kept from the original: run()'s default `env`
    // parameter is process.env, which (via Bun's dotenv auto-load of a real local .env)
    // can carry real Google OAuth credentials. A real incident — a test spawning a browser
    // with them — is what prompted the unconditional strip at run()'s spawn site. Every
    // other caller in this file also called withoutGoogleOAuthEnv(), so the property held
    // only by caller discipline. This test deliberately does NOT call it.
    const probe = join(process.cwd(), "test", "fixtures", "print-google-env.mjs");
    const result = await run(probe, [], {
      ...process.env,
      GOOGLE_OAUTH_CLIENT_ID: "leaked-via-inherited-env",
      GOOGLE_OAUTH_CLIENT_SECRET: "leaked-via-inherited-env",
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      GOOGLE_OAUTH_CLIENT_ID: null,
      GOOGLE_OAUTH_CLIENT_SECRET: null,
    });
  });

  test("--no-env-file prevents .env file leaks to subprocesses", async () => {
    // Same retarget, same weakening, same reason as the test above. This half proves the
    // other door: even with a .env sitting in the child's working directory, run()'s
    // --no-env-file flag stops the runtime loading it, so withoutGoogleOAuthEnv()'s intent
    // survives into the subprocess.
    const scratchDir = await mkdtemp(join(tmpdir(), ".cli-env-isolation-test-"));
    scratchDirectories.push(scratchDir);
    await writeFile(
      join(scratchDir, ".env"),
      "GOOGLE_OAUTH_CLIENT_ID=fake-leaked-id\nGOOGLE_OAUTH_CLIENT_SECRET=fake-leaked-secret\n",
      "utf8",
    );
    const probe = join(process.cwd(), "test", "fixtures", "print-google-env.mjs");
    const result = await run(probe, [], withoutGoogleOAuthEnv(), scratchDir);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      GOOGLE_OAUTH_CLIENT_ID: null,
      GOOGLE_OAUTH_CLIENT_SECRET: null,
    });
  });

  describe("--backend selection", () => {
    test("defaults to the Claude Agent SDK backend when neither --backend nor --agent-stub is given", async () => {
      const result = await selectAgent([], {});
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(ClaudeAgentClient);
    });

    test.each([
      ["--backend", "llm"],
      ["--backend=llm", undefined],
    ])("%s parses and selects the LLM backend", async (flag, value) => {
      const args = value === undefined ? [flag] : [flag, value];
      const result = await selectAgent(
        [...args, "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        connectFake(),
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(LlmAgentClient);
    });

    test("an unknown --backend value is a usage error, not a runtime one", async () => {
      await expect(selectAgent(["--backend", "bogus"], {})).rejects.toThrow("--backend must be claude, llm, codex, cursor, or acp.");
    });

    test("names the slot the app holds the key under: kind, provider, and the profile's origin", async () => {
      // The app compares this origin against every request URL and refuses a mismatch before
      // any network I/O, so the slot the CLI builds is wire contract, not an internal detail.
      const client = new FakeAppClient();
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        async () => client,
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(await slotOfNextFetch(client, "https://api.openai.com/v1/chat/completions")).toEqual({
        kind: "notes-llm", provider: "openai", origin: "https://api.openai.com",
      });
    });

    test("--llm-base-url reaches both the model's transport and the slot origin", async () => {
      const client = new FakeAppClient();
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai-compatible", "--llm-model", "local-model",
          "--llm-base-url", "http://127.0.0.1:1234/v1"],
        {},
        async () => client,
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(providerCalls.at(-1)?.baseURL).toBe("http://127.0.0.1:1234/v1");
      expect(await slotOfNextFetch(client, "http://127.0.0.1:1234/v1/chat/completions")).toEqual({
        kind: "notes-llm", provider: "openai-compatible", origin: "http://127.0.0.1:1234",
      });
    });

    test("falls back to HANDY_NOTES_LLM_PROVIDER/MODEL/BASE_URL when the flags are absent", async () => {
      const client = new FakeAppClient();
      const result = await selectAgent(["--backend", "llm"], {
        HANDY_NOTES_LLM_PROVIDER: "openai-compatible",
        HANDY_NOTES_LLM_MODEL: "local-model",
        HANDY_NOTES_LLM_BASE_URL: "http://127.0.0.1:1234/v1",
      }, async () => client);
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(providerCalls.at(-1)?.baseURL).toBe("http://127.0.0.1:1234/v1");
    });

    test.each([
      ["--llm-model absent", ["--llm-provider", "openai"]],
      ["--llm-provider absent", ["--llm-model", "gpt-5"]],
      ["both absent", []],
    ])("reports what --backend llm needs when %s", async (_label, extra) => {
      const connect = connectFake();
      const result = await selectAgent(["--backend", "llm", ...extra], {}, connect);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toBe("--backend llm needs --llm-provider and --llm-model.");
    });

    test("an unknown --llm-provider is a usage error, the same way an unknown --backend is", async () => {
      await expect(selectAgent(["--backend", "llm", "--llm-provider", "bogus", "--llm-model", "m"], {}, connectFake()))
        .rejects.toThrow("--llm-provider must be openai, anthropic, ollama, or openai-compatible.");
    });

    test("Shorthand not running is reported as something the user can act on", async () => {
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        async () => {
          throw new AppUnavailableError("not-running", "Shorthand is not running: it has published no request socket.");
        },
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toBe("Shorthand is not running. Open the Shorthand app, then retry.");
    });

    test("an app too old to speak the request-socket protocol names the version to upgrade to", async () => {
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        async () => {
          throw new AppUnavailableError("too-old", "Shorthand 0.4.0 speaks request-socket protocol 0; this build needs protocol 1.", "0.4.0");
        },
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toBe("Update Shorthand to 0.5.0 or newer.");
    });

    test("an app NEWER than this build keeps the client's own message, which says so", async () => {
      // "Update Shorthand" would be actively wrong here: the app is ahead, and it is this
      // build that needs upgrading.
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        async () => {
          throw new AppUnavailableError("protocol", "Shorthand 0.9.0 speaks request-socket protocol 2, newer than the protocol 1 this build understands.", "0.9.0");
        },
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toContain("newer than the protocol 1 this build understands");
    });

    test("a base url with no usable origin fails before a connection is opened", async () => {
      // The origin is what the slot is registered under, so it has to be computable before
      // there is an app client to close again.
      let connectCalls = 0;
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai-compatible", "--llm-model", "m", "--llm-base-url", "file:///models"],
        {},
        async () => {
          connectCalls += 1;
          return new FakeAppClient();
        },
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toMatch(/http or https/);
      expect(connectCalls).toBe(0);
    });

    test("hands back a closeApp that releases the request socket", async () => {
      const client = new FakeAppClient();
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        async () => client,
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(client.closed).toBe(false);
      result.closeApp?.();
      expect(client.closed).toBe(true);
    });

    test("the LLM backend reports it cannot drive vault tools, which is what downgrades a link pass", async () => {
      const result = await selectAgent(
        ["--backend", "llm", "--llm-provider", "openai", "--llm-model", "gpt-5"],
        {},
        connectFake(),
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent.supportsVaultTools).toBe(false);
    });

    test("rejects --claude combined with --backend llm instead of silently ignoring one", async () => {
      await expect(selectAgent(["--backend", "llm", "--claude", "C:\\fake\\claude.exe"], {}))
        .rejects.toThrow("--claude cannot be combined with --backend llm");
    });

    describe("--backend cursor and --backend acp", () => {
      async function fakeProgram(name: string): Promise<string> {
        const directory = await mkdtemp(join(tmpdir(), "shorthand-acp-cli-"));
        scratchDirectories.push(directory);
        const path = join(directory, name);
        await writeFile(path, "#!/bin/sh\n", { mode: 0o755 });
        return path;
      }

      test("--backend cursor launches the Cursor program as `<cursor> acp`", async () => {
        const cursor = await fakeProgram("agent");
        expect(acpLaunchFromArgs("cursor", ["--cursor-exe", cursor], {})).toEqual({ ok: true, command: cursor, args: ["acp"] });
      });

      test("--cursor-model is passed to the session, and a blank one is not", async () => {
        const cursor = await fakeProgram("agent");
        expect(acpLaunchFromArgs("cursor", ["--cursor-exe", cursor, "--cursor-model", "gpt-5"], {}))
          .toEqual({ ok: true, command: cursor, args: ["acp"], model: "gpt-5" });
        expect(acpLaunchFromArgs("cursor", ["--cursor-exe", cursor, "--cursor-model=  "], {}))
          .toEqual({ ok: true, command: cursor, args: ["acp"] });
      });

      test("--backend cursor finds Cursor on PATH when --cursor-exe is absent", async () => {
        const cursor = await fakeProgram(process.platform === "win32" ? "agent.cmd" : "agent");
        const directory = dirname(cursor);
        const result = acpLaunchFromArgs("cursor", [], { PATH: directory, HOME: directory, LOCALAPPDATA: directory });
        expect(result.ok && result.command).toBe(cursor);
      });

      test("--backend cursor says what to do when Cursor is not installed", () => {
        const absent = join(tmpdir(), "no-such-home");
        expect(acpLaunchFromArgs("cursor", [], { PATH: "", HOME: absent, LOCALAPPDATA: absent })).toEqual({
          ok: false, message: "Could not find the Cursor command line tool. Install it, or pass --cursor-exe.",
        });
      });

      test("--backend acp needs a program, and has no default to guess", () => {
        expect(acpLaunchFromArgs("acp", [], {})).toEqual({ ok: false, message: "--backend acp needs --acp-exe." });
      });

      test("--backend acp reports a program path that does not exist", () => {
        const missing = join(tmpdir(), "no-such-acp-program");
        expect(acpLaunchFromArgs("acp", ["--acp-exe", missing], {}))
          .toEqual({ ok: false, message: `The ACP program was not found at "${missing}".` });
      });

      test("--acp-args is split on whitespace, the way the plugin splits its arguments field", async () => {
        const program = await fakeProgram("gemini");
        expect(acpLaunchFromArgs("acp", ["--acp-exe", program, "--acp-args=--experimental-acp  --quiet", "--acp-model", "pro"], {}))
          .toEqual({ ok: true, command: program, args: ["--experimental-acp", "--quiet"], model: "pro" });
        expect(acpLaunchFromArgs("acp", ["--acp-exe", program], {})).toEqual({ ok: true, command: program, args: [] });
      });

      test("SHORTHAND_ACP_EXE stands in for --acp-exe", async () => {
        const program = await fakeProgram("gemini");
        expect(acpLaunchFromArgs("acp", [], { SHORTHAND_ACP_EXE: program })).toEqual({ ok: true, command: program, args: [] });
      });

      test("selectAgent builds an ACP client for both, without starting the program", async () => {
        const program = await fakeProgram("agent");
        for (const args of [["--backend", "cursor", "--cursor-exe", program], ["--backend", "acp", "--acp-exe", program]]) {
          const result = await selectAgent(args, {});
          if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
          expect(result.agent).toBeInstanceOf(AcpAgentClient);
          expect(result.agent.supportsVaultTools).toBe(false);
          await result.agent.dispose?.();
        }
      });

      test("a missing program is reported through selectAgent, not thrown", async () => {
        const result = await selectAgent(["--backend", "acp"], {});
        expect(result.ok).toBe(false);
        expect(!result.ok && result.message).toBe("--backend acp needs --acp-exe.");
      });

      test.each(["cursor", "acp"])("rejects --claude combined with --backend %s", async (backend) => {
        await expect(selectAgent(["--backend", backend, "--claude", "/fake/claude"], {}))
          .rejects.toThrow(`--claude cannot be combined with --backend ${backend}`);
      });
    });

    test("--claude-model reaches the Claude client, and a blank one leaves the CLI default", () => {
      expect(claudeClientOptions(["--claude-model", "opus[1m]"])).toEqual({ model: "opus[1m]" });
      expect(claudeClientOptions(["--claude-model=  "])).toEqual({});
      expect(claudeClientOptions([])).toEqual({});
    });

    test("passes catalog effort to the SDK options and leaves blank or absent effort unset", () => {
      expect(claudeClientOptions(["--claude-model=opus", "--claude-effort", "xhigh"])).toEqual({
        model: "opus", effort: "xhigh",
      });
      expect(claudeClientOptions(["--claude-effort=  "])).not.toHaveProperty("effort");
      expect(codexClientOptions(["--codex-model=gpt-5.6-sol", "--codex-effort=ultra"], {}))
        .toMatchObject({ model: "gpt-5.6-sol", modelReasoningEffort: "ultra" });
      expect(codexClientOptions(["--codex-effort=  "], {})).not.toHaveProperty("modelReasoningEffort");
      expect(codexClientOptions([], {})).not.toHaveProperty("modelReasoningEffort");
    });

    test("parses --backend codex and selects the Codex backend", async () => {
      const result = await selectAgent(["--backend", "codex"], {});
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("--codex-exe is resolved into the Codex client's codexPathOverride via detectCodexExecutable", async () => {
      const result = await selectAgent(["--backend", "codex", "--codex-exe", "C:\\tools\\codex.exe"], {});
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("--codex-model is resolved into the Codex client via resolveCodexModel", async () => {
      const result = await selectAgent(["--backend", "codex", "--codex-model", "gpt-5.6-codex"], {});
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("SHORTHAND_CODEX_MODEL is honoured when --codex-model is not passed", async () => {
      const result = await selectAgent(["--backend", "codex"], { SHORTHAND_CODEX_MODEL: "gpt-5.6-codex" });
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("--codex-base-url is resolved into the Codex client via resolveCodexBaseUrl", async () => {
      const result = await selectAgent(["--backend", "codex", "--codex-base-url", "https://compliance.example/v1"], {});
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("SHORTHAND_CODEX_BASE_URL is honoured when --codex-base-url is not passed", async () => {
      const result = await selectAgent(["--backend", "codex"], { SHORTHAND_CODEX_BASE_URL: "https://env.example/v1" });
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).toBeInstanceOf(CodexAgentClient);
      cliCodexClients.push(result.agent as CodexAgentClient);
    });

    test("rejects --claude combined with --backend codex", async () => {
      await expect(selectAgent(["--backend", "codex", "--claude", "C:\\fake\\claude.exe"], {}))
        .rejects.toThrow("--claude cannot be combined with --backend codex");
    });

    test("--agent-stub wins over --backend, and never reaches the app at all", async () => {
      let connectCalls = 0;
      const result = await selectAgent(
        ["--backend", "llm", "--agent-stub", join(process.cwd(), "test", "fixtures", "fake-agent.mjs")],
        {},
        async () => {
          connectCalls += 1;
          return new FakeAppClient();
        },
      );
      if (!result.ok) throw new Error(`expected ok, got: ${result.message}`);
      expect(result.agent).not.toBeInstanceOf(LlmAgentClient);
      expect(result.agent).not.toBeInstanceOf(ClaudeAgentClient);
      expect(connectCalls).toBe(0);
    });

    test("capture --backend llm runs the tick tier, since the LLM backend cannot drive vault tools", async () => {
      const vault = await mkdtemp(join(tmpdir(), ".cli-capture-llm-tick-test-"));
      scratchDirectories.push(vault);
      const configDirectory = await mkdtemp(join(tmpdir(), ".cli-capture-llm-config-"));
      scratchDirectories.push(configDirectory);
      const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
      expect((await run(entry, [
        "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
      ])).code).toBe(0);
      // The only test that exercises selectAgent's DEFAULT connectApp — a real
      // ShorthandAppClient, a real discovery file, a real socket — because in a subprocess
      // there is nothing to inject. The stand-in app says hello and then answers nothing, so
      // the enhancement pass hangs on its first http.fetch. That is enough: the tier is
      // decided before the request is ever sent (runner.ts:189-191), so
      // runUntilStderrContains kills the child the moment "started (tick)" appears.
      //
      // Killing the child sends a real SIGTERM on Linux/macOS (Windows has no such signal,
      // so `.kill()` there terminates the process directly), which runs the CLI's own
      // graceful-shutdown path: it now bounds the wait for that stuck pass by
      // DEFAULT_CONFIG.shutdownTimeoutMs before aborting it (bin/shorthand-notes.ts's
      // runCapture), rather than the pass's own much larger timeoutMs. The 15s bun-level
      // timeout below has to clear that bound plus its own overhead, so it is set above it
      // rather than pared to the minimum this one assertion needs.
      const app = await startStandInApp(configDirectory);
      try {
        const fixture = join(process.cwd(), "test", "fixtures", "fake-stream.mjs");
        const stderr = await runUntilStderrContains(entry, [
          "capture", "--vault", vault, "--note", "meeting.md", "--fake-stream", fixture,
          "--no-reconnect", "--enhance", "--backend", "llm",
          "--llm-provider", "openai-compatible", "--llm-model", "local-model",
          "--llm-base-url", "http://127.0.0.1:1234/v1",
        ], app.environment, "started (tick)");
        expect(stderr).toContain("started (tick)");
      } finally {
        await app.close();
      }
    }, 20_000);

    test("capture --backend llm stops with the app's own message when Shorthand is not running", async () => {
      const vault = await mkdtemp(join(tmpdir(), ".cli-capture-llm-noapp-test-"));
      scratchDirectories.push(vault);
      const configDirectory = await mkdtemp(join(tmpdir(), ".cli-capture-llm-noapp-config-"));
      scratchDirectories.push(configDirectory);
      const entry = join(process.cwd(), "bin", "shorthand-notes.ts");
      expect((await run(entry, [
        "init-note", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
      ])).code).toBe(0);
      const result = await run(entry, [
        "capture", "--vault", vault, "--note", "meeting.md",
        "--fake-stream", join(process.cwd(), "test", "fixtures", "fake-stream.mjs"),
        "--no-reconnect", "--enhance", "--backend", "llm",
        "--llm-provider", "openai", "--llm-model", "gpt-5",
      ], redirectConfigDirectory(configDirectory));
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Shorthand is not running. Open the Shorthand app, then retry.");
    }, 15_000);
  });

  test("capture teardown cancels the live interval timer before a sidecar close failure", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-teardown-timer-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const sidecar = join(vault, "transcript.md");
    const fixture = join(vault, "timer-stream.mjs");
    await writeFile(
      note,
      "<!-- shorthand:notes -->\n- mine\n<!-- shorthand:ai:start -->\n## Summary\nOld\n<!-- shorthand:ai:end -->",
      "utf8",
    );
    await writeFile(
      fixture,
      `process.stdout.write('{"t":"hello","protocol":1,"version":"test","emitted_at":"now"}\\n');
process.stdout.write('{"t":"begin","session":1,"streaming":true,"emitted_at":"now","session_elapsed_ms":0}\\n');
process.stdout.write(JSON.stringify({t:"partial",session:1,speaker:"me",committed:"a".repeat(200),tentative:"",emitted_at:"now",session_elapsed_ms:1})+"\\n");
await new Promise((resolve) => setTimeout(resolve, 1500));
process.stdout.write(JSON.stringify({t:"partial",session:1,speaker:"me",committed:"a".repeat(200)+"b".repeat(200),tentative:"",emitted_at:"now",session_elapsed_ms:2})+"\\n");
await new Promise((resolve) => setTimeout(resolve, 100));
process.stdout.write('{"t":"final","session":1,"speaker":"me","text":"done","emitted_at":"now","session_elapsed_ms":3}\\n');`,
      "utf8",
    );
    const setTimeoutSpy = spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    const closeSpy = spyOn(SidecarWriter.prototype, "close").mockRejectedValue(new Error("close failed"));
    const exitListenersBefore = process.listenerCount("exit");
    try {
      expect(await runCli([
        "capture", "--vault", vault, "--note", note, "--sidecar", sidecar,
        "--fake-stream", fixture, "--no-reconnect", "--enhance", "--agent-stub",
        join(process.cwd(), "test", "fixtures", "fake-agent.mjs"),
      ], process.env)).toBe(1);
      const intervalIndex = setTimeoutSpy.mock.calls.findIndex((call) => (
        typeof call[1] === "number" && call[1] > 20_000 && call[1] <= DEFAULT_CONFIG.thresholds.enhancementIntervalMs
      ));
      expect(intervalIndex).toBeGreaterThanOrEqual(0);
      const intervalTimer = setTimeoutSpy.mock.results[intervalIndex]!.value;
      expect(clearTimeoutSpy.mock.calls.some((call) => call[0] === intervalTimer)).toBe(true);
      expect(process.listenerCount("exit")).toBe(exitListenersBefore);
    } finally {
      closeSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  }, 10_000);

  /**
   * The CRITICAL regression this guards: `gracefulInterrupt`'s first Ctrl+C sets
   * `shutdownRequested`, same as SIGTERM/SIGHUP and a second Ctrl+C do. Gating the
   * enhancement-wait bound on that flag instead of `forcedStop` would abort a first
   * Ctrl+C's in-flight pass at `shutdownGraceMs` too — the normal way a user ends a capture —
   * instead of only on a forced stop. `slow-agent.mjs` holds the tick pass open past
   * `shutdownGraceMs`; only an unbounded wait lets the closing `link` pass still run.
   *
   * `process.emit("SIGINT")` (not a real OS signal) is deliberate, not a shortcut: per the
   * comment on the SIGTERM-based test above, a killed child process on Windows tears down
   * directly rather than delivering a signal a handler can observe, so a real signal cannot
   * exercise `gracefulInterrupt` cross-platform. Emitting it directly on this process invokes
   * whatever `runCli` (executing in-process here, unlike the subprocess tests around it)
   * registered via `process.on("SIGINT", ...)`, without any real signal involved.
   *
   * The stream fixture below is custom, not the shared fake-stream.mjs: that one closes its
   * only session in ~450ms, which left too small a window to reliably land the synthetic
   * SIGINT before runCapture's own `finally` deregisters its signal listeners on `settled`.
   * Holding the session open for 1500ms first gives the poll loop below room to observe
   * "started (tick)" and emit the interrupt while the listener is still attached.
   */
  test("capture's first Ctrl+C still waits for an in-flight pass past shutdownGraceMs and runs the closing pass", async () => {
    const vault = await mkdtemp(join(tmpdir(), ".cli-sigint-wait-test-"));
    scratchDirectories.push(vault);
    const note = join(vault, "meeting.md");
    const sidecar = join(vault, "transcript.md");
    const fixture = join(vault, "hold-open-stream.mjs");
    await writeFile(
      note,
      "<!-- shorthand:notes -->\n- mine\n<!-- shorthand:ai:start -->\n## Summary\nOld\n<!-- shorthand:ai:end -->",
      "utf8",
    );
    await writeFile(
      fixture,
      `process.stdout.write('{"t":"hello","protocol":1,"version":"test","emitted_at":"now"}\\n');
process.stdout.write('{"t":"begin","session":1,"streaming":true,"emitted_at":"now","session_elapsed_ms":0}\\n');
process.stdout.write(JSON.stringify({t:"partial",session:1,speaker:"me",committed:"a".repeat(200),tentative:"",emitted_at:"now",session_elapsed_ms:1})+"\\n");
await new Promise((resolve) => setTimeout(resolve, 1500));
process.stdout.write('{"t":"final","session":1,"speaker":"me","text":"done","emitted_at":"now","session_elapsed_ms":2}\\n');`,
      "utf8",
    );
    const agentStub = join(process.cwd(), "test", "fixtures", "slow-agent.mjs");
    const marker = join(vault, ".slow-agent-marker");
    // Comfortably longer than DEFAULT_CONFIG.enhancement.shutdownGraceMs (12s): if the first
    // Ctrl+C below ever regressed to bounding the wait the way a forced stop does, the pass
    // would be aborted at the grace bound and the process would exit (with "stopping without
    // a final pass" and no rendered section) well before this delay elapses.
    const delayMs = DEFAULT_CONFIG.enhancement.shutdownGraceMs + 3_000;
    // ExecutableAgentStub spawns the stub with no explicit `env`, so it inherits this
    // process's environment directly — there is no other way to hand it these two values.
    process.env.SLOW_AGENT_MARKER = marker;
    process.env.SLOW_AGENT_DELAY_MS = String(delayMs);
    const errorSpy = spyOn(console, "error");
    try {
      const runPromise = runCli([
        "capture", "--vault", vault, "--note", note, "--sidecar", sidecar,
        "--fake-stream", fixture, "--no-reconnect", "--enhance", "--agent-stub", agentStub,
      ]);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (errorSpy.mock.calls.some((call) => String(call[0]).includes("started (tick)"))) break;
        await new Promise((resolveTurn) => setTimeout(resolveTurn, 20));
      }
      expect(errorSpy.mock.calls.some((call) => String(call[0]).includes("started (tick)"))).toBe(true);
      process.emit("SIGINT");
      const code = await runPromise;
      expect(code).toBe(0);
      expect(errorSpy.mock.calls.some((call) => String(call[0]).includes("stopping without a final pass"))).toBe(false);
      expect(await readFile(note, "utf8")).toContain("## Stub summary\nOffline result");
    } finally {
      errorSpy.mockRestore();
      delete process.env.SLOW_AGENT_MARKER;
      delete process.env.SLOW_AGENT_DELAY_MS;
    }
  }, 25_000);

  /**
   * `createEnhanceRunner` is shared by `capture` and `enhance`, so which of
   * DEFAULT_CONFIG.enhancement.timeoutMs / standaloneTimeoutMs applies is entirely down to
   * which constant each command's call site passes in — see the comment above
   * createEnhanceRunner. These construct the runner directly in-process the same way each
   * command does, then enhanceNow invokes the executable agent stub in a subprocess. They spy
   * on the global setTimeout that XState's running-state `after` schedules with the resolved
   * bound, to catch the two constants ever being swapped between call sites. The agent stub
   * resolves fast, so the real 4/10-minute timer this schedules is cleared long before it fires.
   */
  describe("createEnhanceRunner note-taking mode", () => {
    async function requestFor(extraArgs: readonly string[]): Promise<string> {
      const vault = await mkdtemp(join(tmpdir(), ".cli-mode-wiring-test-"));
      scratchDirectories.push(vault);
      const note = join(vault, "meeting.md");
      await writeFile(
        note,
        "<!-- shorthand:notes -->\n- mine\n<!-- shorthand:ai:start -->\n## Summary\nOld\n<!-- shorthand:ai:end -->",
        "utf8",
      );
      const requestFile = join(vault, "request.json");
      const agentStub = join(process.cwd(), "test", "fixtures", "recording-agent.mjs");
      const previous = process.env.SHORTHAND_TEST_AGENT_REQUEST;
      process.env.SHORTHAND_TEST_AGENT_REQUEST = requestFile;
      try {
        const resolved = await createEnhanceRunner(
          note, vault, "markdown", ["--agent-stub", agentStub, ...extraArgs], {}, false,
          DEFAULT_CONFIG.enhancement.timeoutMs,
        );
        if (!resolved.ok) throw new Error(resolved.message);
        expect((await resolved.runner.enhanceNow("tick")).status).toBe("completed");
      } finally {
        if (previous === undefined) delete process.env.SHORTHAND_TEST_AGENT_REQUEST;
        else process.env.SHORTHAND_TEST_AGENT_REQUEST = previous;
      }
      return await readFile(requestFile, "utf8");
    }

    test("--assisted-notes gives the agent the assisted-notes guidance", async () => {
      const request = await requestFor(["--assisted-notes"]);
      expect(request).toContain("thoughtful note-taking partner");
    }, 10_000);

    test("without it the agent gets the meeting guidance", async () => {
      const request = await requestFor([]);
      expect(request).not.toContain("thoughtful note-taking partner");
    }, 10_000);

    test("--guidance-file replaces the note-taking prompt but never the safety rules", async () => {
      const directory = await mkdtemp(join(tmpdir(), ".cli-guidance-file-test-"));
      scratchDirectories.push(directory);
      const file = join(directory, "prompt.md");
      await writeFile(file, "Write the notes as a haiku about pricing.", "utf8");
      const request = await requestFor(["--guidance-file", file]);
      expect(request).toContain("Write the notes as a haiku about pricing.");
      expect(request).not.toContain("thoughtful note-taking partner");
      expect(request).toContain("meetingTitle");
    }, 10_000);

    test("a missing --guidance-file is an error, not a silent default", async () => {
      const resolved = await createEnhanceRunner(
        "meeting.md", tmpdir(), "markdown", ["--guidance-file", join(tmpdir(), "no-such-prompt.md")], {}, false,
        DEFAULT_CONFIG.enhancement.timeoutMs,
      );
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect(resolved.message).toContain("note-taking prompt");
    });
  });

  describe("default-guidance", () => {
    async function printed(args: readonly string[]): Promise<{ code: number; out: string }> {
      const chunks: string[] = [];
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
      try {
        const code = await runCli(["default-guidance", ...args], {});
        return { code, out: chunks.join("") };
      } finally {
        process.stdout.write = write;
      }
    }

    test("prints the meeting prompt, or the assisted-notes one", async () => {
      const meeting = await printed(["--sink", "google"]);
      expect(meeting.code).toBe(0);
      expect(meeting.out.trim()).toBe(defaultEditorialGuidance("meeting", "google-docs"));
      const assisted = await printed(["--assisted-notes", "--sink", "google"]);
      expect(assisted.out.trim()).toBe(defaultEditorialGuidance("assisted-notes", "google-docs"));
    });
  });

  describe("models", () => {
    async function printed(args: readonly string[]): Promise<{ code: number; out: string }> {
      const chunks: string[] = [];
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
      try {
        const code = await runCli(["models", ...args], {});
        return { code, out: chunks.join("") };
      } finally {
        process.stdout.write = write;
      }
    }

    test("a backend whose CLI is missing prints its failure reason as JSON and exits 1", async () => {
      const missing = join(tmpdir(), "shorthand-no-such-cursor-agent.exe");
      const result = await printed(["--backend", "cursor", "--cursor-exe", missing]);
      expect(result.code).toBe(1);
      const parsed = JSON.parse(result.out) as { error: { reason: string; message: string } };
      expect(parsed.error.reason).toBe("executable-not-found");
    });

    test("an unsupported backend is a usage error", async () => {
      const result = await printed(["--backend", "llm"]);
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
    });
  });

  describe("createEnhanceRunner timeout wiring", () => {
    async function scratchNote(): Promise<{ vault: string; note: string }> {
      const vault = await mkdtemp(join(tmpdir(), ".cli-timeout-wiring-test-"));
      scratchDirectories.push(vault);
      const note = join(vault, "meeting.md");
      await writeFile(
        note,
        "<!-- shorthand:notes -->\n- mine\n<!-- shorthand:ai:start -->\n## Summary\nOld\n<!-- shorthand:ai:end -->",
        "utf8",
      );
      return { vault, note };
    }

    test("capture's default timeoutMs is the live per-pass bound, not the standalone one", async () => {
      const { vault, note } = await scratchNote();
      const agentStub = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
      const setTimeoutSpy = spyOn(globalThis, "setTimeout");
      try {
        const resolved = await createEnhanceRunner(
          note, vault, "markdown", ["--agent-stub", agentStub], {}, false,
          DEFAULT_CONFIG.enhancement.timeoutMs,
        );
        if (!resolved.ok) throw new Error(resolved.message);
        expect((await resolved.runner.enhanceNow("tick")).status).toBe("completed");
        const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
        expect(delays).toContain(DEFAULT_CONFIG.enhancement.timeoutMs);
        expect(delays).not.toContain(DEFAULT_CONFIG.enhancement.standaloneTimeoutMs);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    }, 10_000);

    test("enhance's default timeoutMs is the standalone bound, not the live one", async () => {
      const { vault, note } = await scratchNote();
      const agentStub = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
      const setTimeoutSpy = spyOn(globalThis, "setTimeout");
      try {
        const resolved = await createEnhanceRunner(
          note, vault, "markdown", ["--agent-stub", agentStub], {}, false,
          DEFAULT_CONFIG.enhancement.standaloneTimeoutMs,
        );
        if (!resolved.ok) throw new Error(resolved.message);
        expect((await resolved.runner.enhanceNow("tick")).status).toBe("completed");
        const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
        expect(delays).toContain(DEFAULT_CONFIG.enhancement.standaloneTimeoutMs);
        expect(delays).not.toContain(DEFAULT_CONFIG.enhancement.timeoutMs);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    }, 10_000);

    test("HANDY_NOTES_AGENT_TIMEOUT_MS overrides whichever default createEnhanceRunner was given", async () => {
      const { vault, note } = await scratchNote();
      const agentStub = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
      const setTimeoutSpy = spyOn(globalThis, "setTimeout");
      try {
        const resolved = await createEnhanceRunner(
          note, vault, "markdown", ["--agent-stub", agentStub],
          { HANDY_NOTES_AGENT_TIMEOUT_MS: "7000" }, false,
          DEFAULT_CONFIG.enhancement.timeoutMs,
        );
        if (!resolved.ok) throw new Error(resolved.message);
        expect((await resolved.runner.enhanceNow("tick")).status).toBe("completed");
        const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
        expect(delays).toContain(7_000);
        expect(delays).not.toContain(DEFAULT_CONFIG.enhancement.timeoutMs);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    }, 10_000);
  });
});

// Strips the two Google OAuth env vars from an arbitrary env object. Exists as its own
// function (rather than inline in run()) so both withoutGoogleOAuthEnv() (an explicit,
// caller-side "start from a clean process.env" helper) and run() itself (an unconditional,
// structural guard applied to whatever env it's handed) share one implementation.
function stripGoogleOAuthEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GOOGLE_OAUTH_CLIENT_ID: _id, GOOGLE_OAUTH_CLIENT_SECRET: _secret, ...rest } = env;
  return rest;
}

function withoutGoogleOAuthEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...stripGoogleOAuthEnv(process.env), ...overrides };
}

/** The connectApp most LLM-backend tests want: one that succeeds and is never inspected. */
function connectFake(): () => Promise<AppClientLike> {
  return async () => new FakeAppClient();
}

/**
 * Drives one request through the `fetch` the last-built LLM backend was given, and reports
 * the credential slot it arrived at the app under.
 *
 * The wait is a loop rather than a fixed number of turns because `createAppFetch` reads the
 * whole request body before it sends, and how many turns that takes is the `Request`
 * implementation's business, not this test's. The fake never answers, so the returned
 * promise stays pending on purpose — the assertion is about the request, not the response.
 */
async function slotOfNextFetch(client: FakeAppClient, url: string): Promise<unknown> {
  const appFetch = providerCalls.at(-1)?.fetch as typeof globalThis.fetch;
  void appFetch(url, { method: "POST", body: "{}" });
  for (let attempt = 0; attempt < 50 && client.lastSent("http.fetch") === undefined; attempt += 1) {
    await new Promise((resolveTurn) => setTimeout(resolveTurn, 0));
  }
  return client.lastSent("http.fetch")?.params.slot;
}

// Points every environment variable shorthandConfigDirectory() consults at a scratch
// directory, the same way withoutGoogleOAuthEnv's Google-credentials callers already do, so
// requestSocketDiscoveryPath() resolves inside it on every platform and a test never reads
// the real per-user config directory.
function redirectConfigDirectory(configDirectory: string): NodeJS.ProcessEnv {
  return withoutGoogleOAuthEnv({
    APPDATA: configDirectory, XDG_CONFIG_HOME: configDirectory, HOME: configDirectory, USERPROFILE: configDirectory,
  });
}

/**
 * A server that answers the request socket with a hello line and then nothing else, plus the
 * discovery file pointing at it — the minimum for a subprocess CLI to get past
 * `ShorthandAppClient.connect`.
 *
 * A named pipe on Windows and a filesystem socket elsewhere, because that is the split the
 * wire contract specifies and `connect()` inherits it from the discovery file either way.
 */
async function startStandInApp(
  configDirectory: string,
): Promise<Readonly<{ environment: NodeJS.ProcessEnv; close: () => Promise<void> }>> {
  const environment = redirectConfigDirectory(configDirectory);
  const address = process.platform === "win32"
    ? `\\\\.\\pipe\\shorthand-cli-test-${process.pid}-${Date.now()}`
    : join(configDirectory, "request.sock");
  const server: Server = createServer((socket) => {
    socket.write(`${JSON.stringify({ t: "hello", protocol: 1, version: "0.5.0", capabilities: ["credential", "http-fetch", "ws-relay"] })}\n`);
    socket.on("error", () => {});
    // A Readable with no "data" listener stays paused, so the peer's FIN is buffered rather
    // than delivered — this socket never emits "end"/"close" on its own. On Windows a killed
    // pipe client still tears the connection down at the transport layer regardless, but on
    // Linux/macOS the CLI child holds this Unix socket open until its own graceful-shutdown
    // path finishes (bounded by DEFAULT_CONFIG.shutdownTimeoutMs, not instant): resuming the
    // stream is what lets this socket's own "close" fire once that happens, which is what
    // `close()` below is waiting on — otherwise `server.close()`'s callback never runs.
    socket.resume();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(address, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const discovery = requestSocketDiscoveryPath(environment);
  await mkdir(dirname(discovery), { recursive: true });
  await writeFile(discovery, JSON.stringify({ protocol: 1, path: address }), "utf8");
  return {
    environment,
    close: () => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    }),
  };
}

function run(
  entry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    // Unconditional, structural guard: whatever `env` this call received — the
    // process's own inherited environment by default, or an explicit object a caller
    // built — GOOGLE_OAUTH_CLIENT_ID/SECRET never reach spawn() from here. Callers that
    // already pass withoutGoogleOAuthEnv(...) explicitly are stripped twice, which is a
    // no-op; this is defense-in-depth, not a replacement for that caller-side clarity.
    const spawnOptions: any = { stdio: ["ignore", "pipe", "pipe"], env: stripGoogleOAuthEnv(env) };
    if (cwd !== undefined) {
      spawnOptions.cwd = cwd;
    }
    const child = spawn(process.execPath, ["--no-env-file", entry, ...args], spawnOptions);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", rejectRun);
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

// Like run(), but for a command whose OWN retries (the AI SDK wraps a failed call in its
// own backoff, on top of the contract's retry) would otherwise stretch the subprocess's
// lifetime well past what the test needs. Resolves with whatever stderr has accumulated the
// moment it contains `needle`, and kills the child rather than waiting for it to exit — the
// assertion this exists for only needs a status line the runner emits before it ever makes
// the network call the retries are wrapping.
function runUntilStderrContains(
  entry: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  needle: string,
  timeoutMs = 8_000,
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    const spawnOptions: any = { stdio: ["ignore", "pipe", "pipe"], env: stripGoogleOAuthEnv(env) };
    const child = spawn(process.execPath, ["--no-env-file", entry, ...args], spawnOptions);
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectRun(new Error(`Timed out waiting for stderr to contain ${JSON.stringify(needle)}. stderr so far:\n${stderr}`));
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (settled || !stderr.includes(needle)) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolveRun(stderr);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(stderr);
    });
  });
}
