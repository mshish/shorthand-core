import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config.js";
import { SidecarWriter } from "../src/note/sidecar.js";
import { TranscriptStore } from "../src/stream/transcript.js";
import type { WireEvent } from "../src/stream/client.js";

/**
 * How a capture ends. These run the real CLI as a subprocess because the failures were ones
 * only a process can have: never exiting, or ending before the notes were written.
 */
const FAKE_AGENT = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");
const NOTE = "# Meeting\n\n<!-- shorthand:notes -->\n\n<!-- shorthand:ai:start -->\n## Summary\n<!-- shorthand:ai:end -->\n";

const hello = { t: "hello", protocol: 1 };
const idle = { t: "capture_state", phase: "idle" };
const recording = (session: number) => ({ t: "capture_state", phase: "recording", mode: "meeting", publishing: true, session });
const begin = (session: number, emitted_at: string) => ({ t: "begin", session, streaming: true, mode: "meeting", emitted_at, session_elapsed_ms: 0 });
const partial = (session: number, committed: string, session_elapsed_ms = 100) => ({ t: "partial", session, speaker: "me", committed, tentative: "", session_elapsed_ms });
const final = (session: number, text: string) => ({ t: "final", session, speaker: "me", text, session_elapsed_ms: 900 });
type Connection = Readonly<{ steps: ReadonlyArray<readonly [number, object]>; exit?: number }>;

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function vaultWith(script: readonly Connection[]): Promise<string> {
  const vault = await mkdtemp(join(tmpdir(), ".capture-end-test-"));
  scratch.push(vault);
  await writeFile(join(vault, "meeting.md"), NOTE);
  await writeFile(join(vault, "script.json"), JSON.stringify(script));
  return vault;
}

/** Resolves when the CLI exits by itself, or with `code: "still running"` at the limit. */
function capture(
  vault: string,
  extra: readonly string[],
  limitMs: number,
  onOutput: (text: string, kill: (signal: NodeJS.Signals) => void) => void = () => {},
): Promise<Readonly<{ code: number | null | "still running"; output: string }>> {
  const child = spawn(process.execPath, [
    "--no-env-file", join(process.cwd(), "bin", "shorthand-notes.ts"),
    "capture", "--vault", vault, "--note", "meeting.md", "--sidecar", "transcript.md",
    `--fake-stream=${join(process.cwd(), "test", "fixtures", "scripted-stream.mjs")}`, ...extra,
  ], { env: { ...process.env, SHORTHAND_FAKE_SCRIPT: join(vault, "script.json") }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      onOutput(output, (signal) => child.kill(signal));
    });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: "still running", output }); }, limitMs);
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

const read = (vault: string, name: string) => readFile(join(vault, name), "utf8");

describe("a capture ends when its meeting does", () => {
  test("with an ACP agent, whose process otherwise keeps this one alive", async () => {
    const vault = await vaultWith([{ steps: [
      [0, hello], [0, recording(1)], [0, begin(1, "a")], [50, partial(1, "We ship on Friday. ")], [50, final(1, "We ship on Friday.")],
    ] }]);
    const result = await capture(vault, [
      "--exit-after-session", "--enhance", "--backend", "acp", "--acp-exe", join(process.cwd(), "test", "fixtures", "fake-acp-agent.mjs"),
    ], 8_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "meeting.md")).toContain("From the ACP agent");
  }, 12_000);

  test("when the recording ended while the stream was down", async () => {
    const vault = await vaultWith([
      { steps: [[0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "Budget talk. ")]], exit: 0 },
      { steps: [[0, hello], [0, idle]] },
    ]);
    const result = await capture(vault, ["--exit-after-session"], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toContain("Budget talk.");
  }, 10_000);

  // The app restarts numbering at 1, so both recordings are "session 1".
  test("and never takes in the next meeting, even if it began before the stream came back", async () => {
    const vault = await vaultWith([
      { steps: [[0, hello], [0, recording(1)], [0, begin(1, "2026-12-23T09:00:00-05:00")], [30, partial(1, "Meeting one. ")]], exit: 0 },
      { steps: [[0, hello], [0, recording(1)], [0, begin(1, "2026-12-23T10:00:00-05:00")], [30, partial(1, "Private to meeting two. ")]] },
    ]);
    const result = await capture(vault, ["--exit-after-session", "--enhance", "--agent-stub", FAKE_AGENT], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toContain("Meeting one.");
    expect(await read(vault, "transcript.md")).not.toContain("meeting two");
    expect(await read(vault, "meeting.md")).toContain("Offline result");
  }, 10_000);

  test("with its notes, when it began just as the stream said nothing was recording", async () => {
    const vault = await vaultWith([{ steps: [
      [0, [hello, idle, begin(1, "a")]], [20, partial(1, "We ship on Friday. ")], [20, final(1, "We ship on Friday.")],
    ] }]);
    const result = await capture(vault, ["--exit-after-session", "--enhance", "--agent-stub", FAKE_AGENT], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toContain("We ship on Friday.");
    expect(await read(vault, "meeting.md")).toContain("Offline result");
  }, 10_000);

  test("while a reconnect to the same recording carries on", async () => {
    const vault = await vaultWith([
      { steps: [[0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "First half. ")]], exit: 0 },
      { steps: [[0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "First half. Second half. ")], [30, final(1, "First half. Second half.")]] },
    ]);
    const result = await capture(vault, ["--exit-after-session"], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toContain("Second half.");
  }, 10_000);

  test("within the grace period after SIGTERM, with no pass running and an agent that never answers", async () => {
    const vault = await vaultWith([{ steps: [[0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "Short. ")]] }]);
    const stub = join(vault, "hang.mjs");
    await writeFile(stub, "#!/usr/bin/env node\nfor await (const _ of process.stdin);\nsetInterval(() => {}, 1000);\n");
    await chmod(stub, 0o755);
    let signalled = 0;
    const result = await capture(vault, ["--enhance", "--agent-stub", stub], DEFAULT_CONFIG.enhancement.shutdownGraceMs + 6_000, (output, kill) => {
      if (signalled !== 0 || !output.includes("partial session")) return;
      signalled = Date.now();
      kill("SIGTERM");
    });
    expect(result.code).toBe(1);
    expect(Date.now() - signalled).toBeLessThan(DEFAULT_CONFIG.enhancement.shutdownGraceMs + 4_000);
  }, 25_000);
});

describe("a transcript file that cannot be written", () => {
  test("still gets the meeting its closing notes", async () => {
    const vault = await vaultWith([{ steps: [
      [0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "First words. ")], [600, final(1, "First words. The end.")],
    ] }]);
    let edited = false;
    const result = await capture(vault, ["--exit-after-session", "--enhance", "--agent-stub", FAKE_AGENT], 8_000, (output) => {
      if (edited || !output.includes("partial session")) return;
      edited = true;
      setTimeout(() => void writeFile(join(vault, "transcript.md"), "my own edit"), 400);
    });
    expect(result.code).toBe(1);
    expect(await read(vault, "transcript.md")).toBe("my own edit");
    expect(await read(vault, "meeting.md")).toContain("Offline result");
  }, 12_000);

  test("is not one that Obsidian created empty when its link was clicked", async () => {
    const vault = await vaultWith([{ steps: [
      [0, hello], [0, recording(1)], [0, begin(1, "a")], [30, final(1, "The important part.")],
    ] }]);
    await writeFile(join(vault, "transcript.md"), "\n");
    const result = await capture(vault, ["--exit-after-session"], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toStartWith("# Shorthand Transcript");
    expect(await read(vault, "transcript.md")).toContain("The important part.");
  }, 10_000);

  /** Fails the next `failures` renames the way Windows does while something holds the file. */
  async function closeWithHeldFile(failures: number, code: string, onFailure: (path: string) => Promise<void> = async () => {}) {
    const vault = await mkdtemp(join(tmpdir(), ".capture-end-test-"));
    scratch.push(vault);
    const path = join(vault, "transcript.md");
    const store = new TranscriptStore();
    let remaining = 0;
    const heldRename = async (from: string, to: string) => {
      if (remaining > 0) {
        remaining -= 1;
        await onFailure(path);
        throw Object.assign(new Error(`${code}: rename`), { code });
      }
      await rename(from, to);
    };
    const writer = new SidecarWriter(path, { flushIntervalMs: 10_000, fileSystem: { rename: heldRename as typeof rename } });
    writer.on("writeError", () => {});
    const feed = (record: object) => {
      const update = store.ingest(0, record as WireEvent);
      if (update !== null) writer.apply(update);
    };
    feed(begin(1, "a"));
    feed(partial(1, "Early. "));
    await writer.flush();
    feed(final(1, "Early. Last words."));
    remaining = failures;
    const error = await writer.close().then(() => undefined, (reason: Error) => reason.message);
    return { error, text: await readFile(path, "utf8") };
  }

  test.each(["EPERM", "EACCES", "EBUSY"])("keeps the last words when the file is briefly held (%s)", async (code) => {
    const result = await closeWithHeldFile(2, code);
    expect(result.error).toBeUndefined();
    expect(result.text).toContain("Last words.");
  });

  test("gives up at once on a failure that waiting cannot fix", async () => {
    expect((await closeWithHeldFile(1, "ENOSPC")).error).toContain("ENOSPC");
  });

  test("does not overwrite an edit saved by whoever held the file", async () => {
    const result = await closeWithHeldFile(1, "EPERM", (path) => writeFile(path, "their edit"));
    expect(result.error).toContain("changed outside Shorthand");
    expect(result.text).toBe("their edit");
  });
});

/**
 * A host that keeps no transcript (the Shorthand app with "Save transcripts" off) still needs
 * the file while the notes are being written: until then it is the only copy of what was said.
 */
describe("--discard-transcript", () => {
  const meeting = [{ steps: [
    [0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, "We ship on Friday. ")], [30, final(1, "We ship on Friday.")],
  ] }] satisfies readonly Connection[];
  const discard = ["--exit-after-session", "--enhance", "--discard-transcript"];
  const failing = async (vault: string) => {
    const stub = join(vault, "failing.mjs");
    await writeFile(stub, "#!/usr/bin/env node\nprocess.exit(1);\n");
    await chmod(stub, 0o755);
    return stub;
  };
  const files = async (vault: string) => (await readdir(vault)).filter((name) => name.includes("transcript"));

  test("removes the transcript once the notes are finished", async () => {
    const vault = await vaultWith(meeting);
    const result = await capture(vault, [...discard, "--agent-stub", FAKE_AGENT], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "meeting.md")).toContain("Offline result");
    expect(await files(vault)).toEqual([]);
    expect(result.output).not.toContain("transcript-kept:");
  }, 10_000);

  test("keeps it, and says where, when the notes fail", async () => {
    const vault = await vaultWith(meeting);
    const result = await capture(vault, [...discard, "--agent-stub", await failing(vault)], 10_000);
    expect(result.code).toBe(1);
    expect(await read(vault, "transcript.md")).toContain("We ship on Friday.");
    expect(result.output).toContain(`transcript-kept: ${join(vault, "transcript.md")}`);
  }, 15_000);

  test("lets the same note be captured again after the file is gone", async () => {
    const vault = await vaultWith(meeting);
    for (let run = 0; run < 2; run += 1) {
      expect((await capture(vault, [...discard, "--agent-stub", FAKE_AGENT], 6_000)).code).toBe(0);
      expect(await files(vault)).toEqual([]);
    }
  }, 15_000);

  // A first run whose notes failed, or that ran with saving on, left words this run never saw.
  test("takes back only what this capture added to a transcript that was already there", async () => {
    const vault = await vaultWith(meeting);
    const earlier = "# Shorthand Transcript\n\n## Connection 0 · Session 1\n**[COMMIT +00:01.000] me:** Kept from before.\n";
    await writeFile(join(vault, "transcript.md"), earlier);
    const result = await capture(vault, [...discard, "--agent-stub", FAKE_AGENT], 6_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "transcript.md")).toBe(earlier);
  }, 10_000);

  // The closing pass succeeds and the capture exits 0, yet the notes never saw the start.
  test("keeps it when an earlier failed pass lost some of the words for good", async () => {
    const words = "We ship on Friday. ".repeat(1_500);
    const vault = await vaultWith([{ steps: [
      [0, hello], [0, recording(1)], [0, begin(1, "a")], [30, partial(1, words)], [1_500, final(1, words)],
    ] }]);
    const stub = join(vault, "fails-once.mjs");
    await writeFile(stub, `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
const failed = ${JSON.stringify(join(vault, "failed-once"))};
if (!existsSync(failed)) { writeFileSync(failed, ""); process.exit(1); }
await import(${JSON.stringify(FAKE_AGENT)});
`);
    await chmod(stub, 0o755);
    const result = await capture(vault, [...discard, "--agent-stub", stub], 8_000);
    expect(result.code).toBe(0);
    expect(await read(vault, "meeting.md")).toContain("Offline result");
    expect(await read(vault, "transcript.md")).toContain(words.trim());
    expect(result.output).toMatch(/never reached the notes\.\n(.*\n)*transcript-kept: /);
  }, 12_000);

  test("says nothing was kept when the recording was over before it started", async () => {
    const vault = await vaultWith([{ steps: [[0, hello], [0, idle]] }]);
    const result = await capture(vault, [...discard, "--agent-stub", FAKE_AGENT], 6_000);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("transcript-kept:");
  }, 10_000);

  test("is refused without notes, which would leave nothing of the meeting", async () => {
    const vault = await vaultWith(meeting);
    const result = await capture(vault, ["--exit-after-session", "--discard-transcript"], 6_000);
    expect(result.code).toBe(2);
    expect(result.output).toContain("--discard-transcript needs --enhance");
  }, 10_000);
});
