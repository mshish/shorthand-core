#!/usr/bin/env node

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// bin/ is INTERNAL to core, not a consumer of it, so it may reach past the public
// entry point. It does so in exactly one place: `read-block` and `set-sections`
// call `readCurrentBlock`/`writeSections` directly. Consequence to record — those
// two commands are Markdown-block-format-coupled and cannot follow core out of
// this repo without the block writer coming with them.
import { ExecutableAgentStub } from "../src/agent/client.js";
import { readCurrentBlock, writeSections } from "../src/note/writer.js";
import {
  AcpAgentClient,
  AgentCatalogError,
  AppUnavailableError,
  ClaudeAgentClient,
  CodexAgentClient,
  createAppFetch,
  DEFAULT_CONFIG,
  defaultEditorialGuidance,
  detectClaudeExecutable,
  detectCodexExecutable,
  detectCursorExecutable,
  detectShorthandExecutable,
  EnhanceRunner,
  listAcpModels,
  listClaudeModels,
  listCodexModels,
  LlmAgentClient,
  llmEndpointOrigin,
  resolveCodexBaseUrl,
  resolveCodexModel,
  ShorthandAppClient,
  SidecarWriter,
  StreamClient,
  TranscriptStore,
  enhancementDelta,
  type AgentClient,
  type AgentTier,
  type AppClientLike,
  type AppCredentialSlot,
  type ExitDiagnosis,
  type LlmProfile,
  type LlmProviderId,
  type NoteCaptureOutcome,
  type NoteSink,
  type PassOutcome,
  type Section,
} from "shorthand-core";
import {
  buildNoteScaffold,
  linkTranscriptFrontmatter,
  MarkdownNoteSink,
  transcriptWikilink,
} from "shorthand-core/markdown";
import type { GoogleTranscriptMirror, TabTitleStyle } from "shorthand-core/google";
import type { NoteCraftApi, NoteCraftTranscriptMirror } from "shorthand-core/notecraft";

function usage(message?: string): number {
  if (message !== undefined) console.error(message);
  console.error(
    "Usage:\n  shorthand-notes capture --note <meeting-note.md> [--vault <path>] [--sidecar <transcript.md>] [--shorthand <path>] [--fake-stream [script-path]] [--no-reconnect] [--exit-after-session] [--enhance] [--discard-transcript] [--assisted-notes] [--guidance-file <path>] [--sink markdown|google|notecraft] [--google-document <id> | --google-tab-in <id> [--google-tab-under <title>] [--google-tab-title-style date|weekday]] [--google-transcript] [--notecraft-notebooks <folder>] [--notecraft-section <path>] [--notecraft-week <title>] [--notecraft-cli <path>] [--notecraft-transcript] [--backend claude|llm|codex|cursor|acp] [--agent-stub <script>] [--claude <path>] [--claude-model <model>] [--claude-effort <effort>] [--codex-exe <path>] [--codex-model <model>] [--codex-effort <effort>] [--codex-base-url <url>] [--cursor-exe <path>] [--cursor-model <model>] [--acp-exe <path>] [--acp-args <args>] [--acp-model <model>] [--llm-provider openai|anthropic|ollama|openai-compatible] [--llm-model <model>] [--llm-base-url <url>]\n  shorthand-notes enhance --note <path> --transcript <path> [--vault <path>] [--tier tick|link] [--sink markdown|google|notecraft] [--google-document <id> | --google-tab-in <id> [--google-tab-under <title>] [--google-tab-title-style date|weekday]] [--notecraft-notebooks <folder>] [--notecraft-section <path>] [--notecraft-week <title>] [--notecraft-cli <path>] [--backend claude|llm|codex|cursor|acp] [--dry-run] [--agent-stub <script>] [--claude <path>] [--claude-model <model>] [--claude-effort <effort>] [--codex-exe <path>] [--codex-model <model>] [--codex-effort <effort>] [--codex-base-url <url>] [--cursor-exe <path>] [--cursor-model <model>] [--acp-exe <path>] [--acp-args <args>] [--acp-model <model>] [--llm-provider openai|anthropic|ollama|openai-compatible] [--llm-model <model>] [--llm-base-url <url>]\n  shorthand-notes init-note --vault <path> --note <path> [--title <text>] [--sidecar <path>]\n  shorthand-notes read-block --note <path> [--vault <path>]\n  shorthand-notes set-sections --note <path> [--vault <path>] --json <file> (--expect-hash <sha256> | --force)\n  shorthand-notes default-guidance [--assisted-notes] [--sink markdown|google|notecraft]\n\n--backend llm makes its requests through the running Shorthand app, which holds the provider key; open Shorthand before capture.",
  );
  return 2;
}

function timestampName(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.md`;
}

const KNOWN_FLAGS = new Set([
  "--note", "--vault", "--sidecar", "--shorthand", "--fake-stream", "--no-reconnect",
  "--title", "--json", "--expect-hash", "--force", "--enhance", "--transcript",
  "--tier", "--dry-run", "--agent-stub", "--claude", "--claude-model", "--claude-effort", "--sink", "--backend", "--codex-exe",
  "--codex-model", "--codex-effort", "--codex-base-url", "--llm-provider", "--llm-model", "--llm-base-url",
  "--exit-after-session", "--discard-transcript", "--cursor-exe", "--cursor-model", "--acp-exe", "--acp-args", "--acp-model",
  "--google-document", "--google-tab-in", "--google-tab-under", "--google-tab-title-style", "--google-transcript", "--assisted-notes", "--guidance-file",
  "--notecraft-notebooks", "--notecraft-section", "--notecraft-week", "--notecraft-cli", "--notecraft-transcript",
]);

type SinkKind = "markdown" | "google" | "notecraft";

/** `--sink`, defaulting to markdown; undefined when the value names no sink. */
function sinkKind(args: readonly string[]): SinkKind | undefined {
  const value = argumentValue(args, "--sink") ?? "markdown";
  return value === "markdown" || value === "google" || value === "notecraft" ? value : undefined;
}

const SINK_USAGE = "--sink must be markdown, google or notecraft.";

class ArgumentError extends Error {}

/**
 * Which Google Doc the notes go to when it is not the credentials file's shared one.
 * `--google-document`: the host made a doc for this note alone (the app's "a doc per
 * meeting" setting), so the notes go in its first tab. `--google-tab-in`: a shared doc the
 * host chose (its daily or weekly doc, or the last meeting's doc), so the note gets a new
 * tab there, as it would in the credentials file's doc. `--google-tab-under` nests that tab
 * under a top-level tab of the given title (the app's week), and `--google-tab-title-style
 * weekday` names it "Mon 11-30 - Title" instead of "2026-11-30 - Title".
 */
function googleDocumentOptions(
  args: readonly string[],
): { documentId?: string; tabInDocumentId?: string; parentTabTitle?: string; tabTitleStyle?: TabTitleStyle } {
  const ownDocument = argumentValue(args, "--google-document");
  const tabInDocument = argumentValue(args, "--google-tab-in");
  const parentTitle = argumentValue(args, "--google-tab-under");
  const style = argumentValue(args, "--google-tab-title-style");
  if (style !== undefined && style !== "date" && style !== "weekday") {
    throw new ArgumentError(`--google-tab-title-style must be date or weekday, not ${style}`);
  }
  return {
    ...(ownDocument === undefined ? {} : { documentId: ownDocument }),
    ...(tabInDocument === undefined ? {} : { tabInDocumentId: tabInDocument }),
    ...(parentTitle === undefined ? {} : { parentTabTitle: parentTitle }),
    ...(style === undefined ? {} : { tabTitleStyle: style }),
  };
}

/**
 * The one headless NoteCraft MCP server this process runs, started the first time the sink
 * or the transcript mirror needs it and shared by both. `--notecraft-cli` says where
 * notecraft-cli is (else NOTECRAFT_CLI, else the PATH) and `--notecraft-notebooks` which
 * notebooks folder it opens (else NoteCraft's own setting).
 */
let noteCraftConnection: Promise<NoteCraftApi> | undefined;

function noteCraft(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<NoteCraftApi> {
  noteCraftConnection ??= (async () => {
    // Loaded dynamically, like the Google sink, so the default Markdown path never loads it.
    const { openNoteCraft } = await import("shorthand-core/notecraft");
    const executable = argumentValue(args, "--notecraft-cli");
    const notebooksFolder = argumentValue(args, "--notecraft-notebooks");
    return openNoteCraft(environment, {
      ...(executable === undefined ? {} : { executable }),
      ...(notebooksFolder === undefined ? {} : { notebooksFolder: resolveFrom(process.cwd(), notebooksFolder) }),
    });
  })();
  return noteCraftConnection;
}

/** Stops the NoteCraft server, if this process started one; it holds the event loop open. */
async function closeNoteCraft(): Promise<void> {
  const connection = noteCraftConnection;
  noteCraftConnection = undefined;
  if (connection !== undefined) await (await connection).close();
}

/**
 * Where the meeting's page goes: `--notecraft-section` names the section (or, with
 * `--notecraft-week`, the notebook or section group holding a section per week), and
 * `--notecraft-week` names this week's section ("Dec 21 – Dec 27").
 */
function noteCraftSection(args: readonly string[]): { section?: string; week?: string } {
  const section = argumentValue(args, "--notecraft-section");
  const week = argumentValue(args, "--notecraft-week");
  return { ...(section === undefined ? {} : { section }), ...(week === undefined ? {} : { week }) };
}

function argumentValue(args: readonly string[], flag: string, optionalValue = false): string | undefined {
  const assigned = args.find((argument) => argument.startsWith(`${flag}=`));
  if (assigned !== undefined) {
    const value = assigned.slice(flag.length + 1);
    if (value.length === 0 && !optionalValue) throw new ArgumentError(`${flag} requires a value.`);
    return value.length === 0 ? undefined : value;
  }
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const candidate = args[index + 1];
  const isKnownFlag = candidate !== undefined && [...KNOWN_FLAGS].some((known) => candidate === known || candidate.startsWith(`${known}=`));
  if (candidate === undefined || isKnownFlag) {
    if (optionalValue) return undefined;
    throw new ArgumentError(`${flag} requires a value.`);
  }
  return candidate;
}

function resolveFrom(base: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(base, value);
}

/**
 * Prints the built-in note-taking prompt, so a host can show it and let someone start their
 * own from it. The safety rules are not part of it: no `--guidance-file` can replace them.
 */
function printDefaultGuidance(args: readonly string[]): number {
  const sink = sinkKind(args);
  if (sink === undefined) return usage(SINK_USAGE);
  const mode = args.includes("--assisted-notes") ? "assisted-notes" : "meeting";
  process.stdout.write(`${defaultEditorialGuidance(mode, sink === "google" ? "google-docs" : sink === "notecraft" ? "notecraft" : "obsidian")}\n`);
  return 0;
}

/**
 * Prints one backend's model catalog as a single JSON line, so a host that is not TypeScript
 * (the Shorthand app) can build the same picker and sign-in check the Obsidian plugin builds
 * from `listClaudeModels`/`listCodexModels`/`listAcpModels`.
 *
 * Success is `{"catalog": AgentCatalog}` and exit 0 — including `signedIn: false`, which is a
 * state the host prompts on, not a failure. A fetch that could not complete is
 * `{"error": {"reason": CatalogFailureReason, "message": string}}` and exit 1, keyed on
 * `reason` for the same reason catalog.ts gives: the message is prose and may change.
 */
async function printModels(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<number> {
  const backend = argumentValue(args, "--backend");
  let fetchCatalog: () => Promise<unknown>;
  if (backend === "claude") {
    const override = argumentValue(args, "--claude");
    fetchCatalog = () => listClaudeModels(override === undefined ? {} : { executableOverride: override });
  } else if (backend === "codex") {
    const override = argumentValue(args, "--codex-exe");
    fetchCatalog = () => listCodexModels({ environment, ...(override === undefined ? {} : { codexPathOverride: override }) });
  } else if (backend === "cursor") {
    const override = argumentValue(args, "--cursor-exe");
    fetchCatalog = () => listAcpModels({ environment, args: ["acp"], ...(override === undefined ? {} : { executableOverride: override }) });
  } else {
    return usage("models needs --backend claude, codex, or cursor.");
  }
  try {
    process.stdout.write(`${JSON.stringify({ catalog: await fetchCatalog() })}
`);
    return 0;
  } catch (error) {
    if (!(error instanceof AgentCatalogError)) throw error;
    process.stdout.write(`${JSON.stringify({ error: { reason: error.reason, message: error.message } })}
`);
    return 1;
  }
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === "capture") return await runCapture(args, environment);
    if (command === "enhance") return await runEnhance(args, environment);
    if (command === "init-note") return await initializeNote(args);
    if (command === "read-block") return await readBlock(args);
    if (command === "set-sections") return await setSections(args);
    if (command === "default-guidance") return printDefaultGuidance(args);
    if (command === "models") return await printModels(args, environment);
    return usage("Expected capture, enhance, init-note, read-block, set-sections, default-guidance, or models.");
  } catch (error) {
    if (error instanceof ArgumentError) return usage(error.message);
    throw error;
  }
}

async function runCapture(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<number> {

  const noteArg = argumentValue(args, "--note");
  if (noteArg === undefined) return usage("--note is required.");
  // `--discard-transcript`: a host that keeps no transcript wants the sidecar gone once the
  // notes are finished. Not before, and not when they fail: until the notes hold what was
  // said, the file is the only copy, and it is what survives a crash.
  const discardTranscript = args.includes("--discard-transcript");
  if (discardTranscript && !args.includes("--enhance")) {
    return usage("--discard-transcript needs --enhance: without notes, nothing of the recording would be left.");
  }

  const vault = resolve(argumentValue(args, "--vault") ?? process.cwd());
  const note = resolveFrom(vault, noteArg);
  let noteContent: string;
  try {
    noteContent = await readFile(note, "utf8");
  } catch (error) {
    console.error(`Cannot read meeting note ${note}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const sidecarArg = argumentValue(args, "--sidecar");
  const linkedSidecar = transcriptWikilink(noteContent);
  const linkedSidecarFile = linkedSidecar === undefined || /\.md$/i.test(linkedSidecar)
    ? linkedSidecar
    : `${linkedSidecar}.md`;
  const sidecarPath = sidecarArg !== undefined
    ? resolveFrom(vault, sidecarArg)
    : linkedSidecarFile !== undefined
      ? resolveFrom(vault, linkedSidecarFile)
      : join(vault, DEFAULT_CONFIG.sidecarDirectory, timestampName(new Date()));
  if (sidecarArg !== undefined && linkedSidecarFile !== undefined) {
    const linkedPath = resolveFrom(vault, linkedSidecarFile);
    if (!pathsEqual(linkedPath, sidecarPath)) {
      console.error(`--sidecar does not match the meeting note's shorthand-transcript link (${linkedSidecar}). The meeting note is read-only during capture.`);
      return 1;
    }
  }
  if (pathsEqual(sidecarPath, note)) {
    console.error("--sidecar must not resolve to the read-only --note path.");
    return 1;
  }
  let noteLinked = linkedSidecarFile !== undefined;
  if (!noteLinked) {
    const relativeSidecar = relative(vault, sidecarPath).replaceAll("\\", "/").replace(/\.md$/i, "");
    const linked = await linkTranscriptFrontmatter(note, relativeSidecar);
    if (linked.status === "error") {
      console.error(linked.error.message);
      return 1;
    }
    if (linked.status === "note-locked" || linked.status === "retry") {
      console.error(linked.status === "note-locked"
        ? `Meeting note is locked and could not be linked: ${note}`
        : `Meeting note changed repeatedly while adding the transcript link: ${note}`);
      return 3;
    }
    noteLinked = true;
  }
  let enhancer: EnhanceRunner | undefined;
  let notesSink: NoteSink | undefined;
  let closeApp: (() => void) | undefined;
  if (args.includes("--enhance")) {
    const sinkArg = sinkKind(args);
    if (sinkArg === undefined) return usage(SINK_USAGE);
    const resolved = await createEnhanceRunner(
      note, vault, sinkArg, args, environment, false, DEFAULT_CONFIG.enhancement.timeoutMs, new Date(),
    );
    if (!resolved.ok) {
      await closeNoteCraft();
      console.error(resolved.message);
      return 1;
    }
    enhancer = resolved.runner;
    notesSink = resolved.sink;
    closeApp = resolved.closeApp;
  }
  const fake = args.some((argument) => argument === "--fake-stream" || argument.startsWith("--fake-stream="));
  const suppliedFixture = fake ? argumentValue(args, "--fake-stream", true) : undefined;
  const bundledFixture = resolve(dirname(fileURLToPath(import.meta.url)), "../test/fixtures/fake-stream.mjs");
  const fixture = suppliedFixture === undefined ? bundledFixture : resolveFrom(process.cwd(), suppliedFixture);
  const handyBinary = detectShorthandExecutable(argumentValue(args, "--shorthand"), environment);
  const client = new StreamClient({
    command: fake ? process.execPath : handyBinary,
    args: fake ? [fixture] : DEFAULT_CONFIG.followStreamArgs,
    maxReconnectAttempts: DEFAULT_CONFIG.reconnect.maxAttempts,
    backoffMs: DEFAULT_CONFIG.reconnect.backoffMs,
    reconnectOnExit: !args.includes("--no-reconnect"),
    drainTimeoutMs: DEFAULT_CONFIG.drainTimeoutMs,
  });
  const transcript = new TranscriptStore();
  // `--google-transcript`: keep a copy of the transcript in its own tab of the Google Doc
  // the notes go to (a child tab of the meeting's tab, or a top-level tab in a meeting's
  // own `--google-document`). The sidecar file is still written as usual.
  let transcriptMirror: GoogleTranscriptMirror | undefined;
  if (args.includes("--google-transcript")) {
    // Loaded dynamically for the same reason as the Google sink in createEnhanceRunner.
    const { resolveGoogleTranscriptMirror } = await import("shorthand-core/google");
    const resolvedMirror = await resolveGoogleTranscriptMirror(note, environment, {
      ...googleDocumentOptions(args),
      intervalMs: DEFAULT_CONFIG.googleTranscriptIntervalMs,
      onError: (message) => console.error(message),
    });
    if (!resolvedMirror.ok) {
      await enhancer?.dispose();
      closeApp?.();
      await closeNoteCraft();
      console.error(resolvedMirror.message);
      return 1;
    }
    transcriptMirror = resolvedMirror.mirror;
  }
  // `--notecraft-transcript`: the same, as a "Transcript" subpage of the meeting's NoteCraft page.
  let noteCraftTranscript: NoteCraftTranscriptMirror | undefined;
  if (args.includes("--notecraft-transcript")) {
    const { resolveNoteCraftTranscriptMirror } = await import("shorthand-core/notecraft");
    const resolvedMirror = await resolveNoteCraftTranscriptMirror(note, environment, {
      api: await noteCraft(args, environment),
      ...noteCraftSection(args),
      intervalMs: DEFAULT_CONFIG.googleTranscriptIntervalMs,
      onError: (message) => console.error(message),
    });
    if (!resolvedMirror.ok) {
      await enhancer?.dispose();
      closeApp?.();
      await transcriptMirror?.close();
      await closeNoteCraft();
      console.error(resolvedMirror.message);
      return 1;
    }
    noteCraftTranscript = resolvedMirror.mirror;
  }
  const mirrors = [transcriptMirror, noteCraftTranscript].filter((mirror) => mirror !== undefined);
  const sidecar = new SidecarWriter(sidecarPath, {
    flushIntervalMs: DEFAULT_CONFIG.sidecarFlushIntervalMs,
    ...(mirrors.length === 0 ? {} : { onCommit: (content: string) => { for (const mirror of mirrors) mirror.offer(content); } }),
  });
  let exitCode = 0;
  let interruptCount = 0;
  let shutdownRequested = false;
  // Set only by the paths that mean "stop now, don't wait": a second Ctrl+C, or
  // SIGTERM/SIGHUP. A first Ctrl+C sets `shutdownRequested` but not this — it still means
  // "wind down the current session and finish normally", so the enhancement wait below must
  // stay unbounded for it, the same as a capture that ends without any signal at all.
  let forcedStop = false;
  // `--exit-after-session`: a host that starts one capture per recording (the Shorthand
  // app filling a Google Doc for one meeting, say) wants this process to end when that
  // recording does, not to wait for the next one. The first session's terminal event asks
  // the client to drain and stop; so does an idle `capture_state` seen before any session,
  // which means the recording this capture was started for already ended.
  const exitAfterSession = args.includes("--exit-after-session");
  let sessionSeen = false;
  // Which recording this capture belongs to. Session numbers restart at 1 when the app
  // does, so the number alone cannot tell a replayed `begin` from the next meeting's; the
  // replay keeps the timestamp it was first produced with, which can.
  let ownSession: string | undefined;
  let foreignSession = false;
  // The recording this capture was started for was already over when it attached.
  let missedRecording = false;
  let exitAfterSessionRequested = false;
  const requestExitAfterSession = () => {
    if (exitAfterSessionRequested) return;
    exitAfterSessionRequested = true;
    shutdownRequested = true;
    client.stopAfterDrain();
  };

  // Live passes wait for `begin()`: both write the same target. The transcript does not.
  let notesReady = false;
  let wordsHeard = false;
  client.on("event", ({ generation, record }) => {
    if (exitAfterSession && record.t === "begin") {
      const identity = `${record.session}@${record.emitted_at ?? ""}`;
      ownSession ??= identity;
      if (identity !== ownSession && !foreignSession) {
        // Reconnected (the app restarted, say) after this capture's recording ended and
        // another one began. Its words belong in that meeting's notes, never in these.
        foreignSession = true;
        console.error("A different recording has started; --exit-after-session is stopping.");
        exitAfterSessionRequested = true;
        shutdownRequested = true;
        // Not a drain: a drain waits for the open session to end, and that one isn't ours.
        queueMicrotask(() => client.forceStop());
      }
    }
    if (foreignSession) return;
    const update = transcript.ingest(generation, record);
    if (update !== null) sidecar.apply(update);
    if (enhancer !== undefined && update !== null) {
      const delta = enhancementDelta(update);
      if (delta.length > 0) {
        wordsHeard = true;
        enhancer.appendTranscript(delta);
        if (notesReady) enhancer.requestTick();
      }
    }
    if (record.t === "partial") {
      console.log(`[generation ${generation}] partial session=${record.session} speaker=${record.speaker} committed=${record.committed.length}`);
    } else if (record.t === "begin" && !record.streaming) {
      console.error(`[generation ${generation}] session=${record.session} is non-streaming; partial transcript updates will not be available before final.`);
    } else if (record.t === "capture_state") {
      // `capture_state`/`refused`/`start_failed` carry no plain, always-present `session`
      // (see client.ts's `WireEvent` comment), so they must not fall into the generic
      // `session=${record.session}` branch below — that would print the literal string
      // "session=undefined" for `capture_state` whenever it is idle, and silently drop
      // `phase`/`mode`/`publishing` entirely even when a session is active.
      console.log(
        `[generation ${generation}] capture_state phase=${record.phase}` +
          `${record.mode === undefined ? "" : ` mode=${record.mode}`}` +
          `${record.publishing === undefined ? "" : ` publishing=${String(record.publishing)}`}` +
          `${record.session === undefined ? "" : ` session=${record.session}`}`,
      );
    } else if (record.t === "refused") {
      console.error(`[generation ${generation}] refused${record.mode === undefined ? "" : ` mode=${record.mode}`} reason=${record.reason}`);
    } else if (record.t === "start_failed") {
      console.error(
        `[generation ${generation}] start_failed${record.mode === undefined ? "" : ` mode=${record.mode}`}` +
          `${record.code === undefined ? "" : ` code=${record.code}`}: ${record.message}`,
      );
    } else if (record.t !== "hello") {
      console.log(`[generation ${generation}] ${record.t} session=${record.session}`);
    }
    if (exitAfterSession) {
      if (record.t === "begin") sessionSeen = true;
      if (record.t === "capture_state" && record.session !== undefined) sessionSeen = true;
      const terminal = record.t === "final" || record.t === "no_speech" || record.t === "cancel" ||
        record.t === "error";
      if (terminal) {
        sessionSeen = true;
        // Deferred a turn so the client records the terminal event (and drops the session
        // from its active set) before it is asked to drain.
        queueMicrotask(requestExitAfterSession);
      } else if (record.t === "capture_state" && record.session === undefined) {
        // `capture_state` only ever follows `hello`, so on a reconnect this means the
        // recording ended while the stream was down. Its terminal event is not coming.
        console.error(sessionSeen
          ? "The recording ended while the stream was disconnected; --exit-after-session is stopping."
          : "No recording is in progress; --exit-after-session is stopping.");
        if (!sessionSeen) missedRecording = true;
        queueMicrotask(requestExitAfterSession);
      }
    }
  });
  client.on("connectionError", ({ record }) => {
    console.error(`Shorthand connection error ${record.code}: ${record.message}`);
    exitCode = 1;
  });
  client.on("parseError", ({ error }) => console.error(`Ignored malformed stream record: ${error.message}`));
  client.on("protocolError", ({ error }) => {
    console.error(error.message);
    exitCode = 1;
  });
  client.on("processError", ({ error, command: configuredCommand }) => {
    console.error(`Failed to start Shorthand follow-stream binary "${configuredCommand}": ${error.message}`);
    exitCode = 1;
  });
  client.on("disconnect", ({ generation, diagnosis }) => {
    for (const update of transcript.markConnectionEnded(generation)) sidecar.apply(update);
    if (!diagnosis.clean) {
      console.error(diagnosis.message);
      if (!shutdownRequested) exitCode = diagnosis.code === 2 ? 2 : 1;
    }
  });
  client.on("reconnect", ({ generation, attempt, delayMs, gap }) => {
    if (gap) sidecar.addReconnectWarning(generation);
    console.error(`Stream disconnected; reconnect ${attempt} in ${delayMs}ms (generation ${generation}).`);
  });
  client.on("drainTimeout", ({ timeoutMs }) => {
    console.error(`Drain timed out after ${timeoutMs}ms; forcing the follow-stream child to stop.`);
    exitCode = 1;
  });
  client.on("giveUp", ({ attempts }) => {
    console.error(`Stream reconnect limit reached after ${attempts} attempts.`);
    exitCode = 1;
  });
  // Not an exit code by itself: every flush writes the whole transcript, so the next one
  // repairs it. `sidecar.close()` below is what decides whether the file ended up complete.
  sidecar.on("writeError", ({ error }) => {
    console.error(`Sidecar write failed for ${sidecarPath}: ${error.message}`);
  });

  const settled = new Promise<ExitDiagnosis>((resolveSettled) => client.once("settled", resolveSettled));
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  let armShutdownTimeout = () => {};
  const shutdownTimeout = new Promise<void>((resolveTimeout) => {
    armShutdownTimeout = () => {
      if (shutdownTimer !== undefined) return;
      shutdownTimer = setTimeout(() => {
        console.error(`Shutdown timed out after ${DEFAULT_CONFIG.shutdownTimeoutMs}ms; forcing the child process to stop.`);
        exitCode = 1;
        client.forceStop();
        resolveTimeout();
      }, DEFAULT_CONFIG.shutdownTimeoutMs);
    };
  });
  const gracefulInterrupt = () => {
    shutdownRequested = true;
    armShutdownTimeout();
    interruptCount += 1;
    if (interruptCount === 1) {
      console.error("Stopping after the active session's terminal event; press Ctrl+C again to force.");
      client.stopAfterDrain();
    } else {
      forcedStop = true;
      client.forceStop();
    }
  };
  const forcedShutdown = () => {
    shutdownRequested = true;
    forcedStop = true;
    armShutdownTimeout();
    client.forceStop();
  };
  process.on("SIGINT", gracefulInterrupt);
  process.on("SIGTERM", forcedShutdown);
  process.on("SIGHUP", forcedShutdown);

  let notesBegun = false;
  let notesFinished = false;
  const finishNotes = async (sinkToFinish: NoteSink | undefined, outcome: NoteCaptureOutcome) => {
    if (sinkToFinish?.finish === undefined || !notesBegun || notesFinished) return;
    notesFinished = true;
    try {
      await sinkToFinish.finish(outcome);
    } catch (error) {
      console.error(`Could not update the notes' status line: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const beginNotes = async () => {
    try {
      if (notesSink?.begin !== undefined) {
        // Before it returns: a stop that cuts it off can find the status line already written.
        notesBegun = true;
        await notesSink.begin();
      }
    } catch (error) {
      console.error(`Could not add the notes' status line: ${error instanceof Error ? error.message : String(error)}`);
    }
    notesReady = true;
    if (enhancer !== undefined && enhancer.state.pendingCharacters > 0) enhancer.requestTick();
  };
  let sidecarComplete = true;
  let transcriptDiscarded = false;
  try {
    let begun: Promise<void> | undefined;
    try {
      // Together, not in turn: the status line is one or more requests to a remote
      // document, and nothing said while they are in flight is replayed to a late follower.
      client.start();
      begun = beginNotes();
      await Promise.race([settled, shutdownTimeout]);
    } finally {
      process.off("SIGINT", gracefulInterrupt);
      process.off("SIGTERM", forcedShutdown);
      process.off("SIGHUP", forcedShutdown);
      if (shutdownTimer !== undefined) clearTimeout(shutdownTimer);
      enhancer?.stopLiveTicks();
      try {
        await sidecar.close();
      } catch {
        // Already reported by `writeError`. The notes come from the transcript in memory,
        // so losing the file must not also cost the meeting its closing pass.
        sidecarComplete = false;
      }
      await Promise.all(mirrors.map((mirror) => mirror.close()));
    }
    if (!sidecarComplete) exitCode = 1;
    // A forced stop waits for it too, briefly: a status line that lands after the last one
    // would say "Taking notes" for good.
    const graceEnds = Date.now() + DEFAULT_CONFIG.enhancement.shutdownGraceMs;
    await (forcedStop ? within(graceEnds - Date.now(), begun) : begun);
    // A session can start in the moment between that snapshot and the stop it asked for.
    if (missedRecording && !sessionSeen) {
      // Exit 0 would tell the host that notes were saved for a recording that has none, and
      // a closing pass has nothing to say. The last stderr line is the reason a host shows.
      exitCode = 1;
      await finishNotes(notesSink, "stopped");
      console.error("The recording ended before note-taking could start, so it has no notes.");
    } else if (enhancer !== undefined) {
      // An in-flight pass is otherwise bounded only by its own per-pass timeoutMs — up to
      // DEFAULT_CONFIG.enhancement.timeoutMs (four minutes for a live capture) — because
      // that is the deadline the runner's state machine enforces regardless of why capture
      // is ending. That is the wrong bound only once shutdown has stopped being graceful: a
      // backend that never answers (an app that accepted the connection but never replies to
      // an in-flight http.fetch, say) would keep this process alive for minutes after
      // SIGTERM/SIGHUP or a second Ctrl+C, which defeats the point of asking it to stop. A
      // first Ctrl+C, and a capture ending with no signal at all, both still mean "let the
      // current pass finish and run the closing one" — gating on `shutdownRequested` instead
      // of `forcedStop` here would abort that first-Ctrl+C pass too, which is the normal way
      // to end a capture. Racing the wait against `shutdownGraceMs` (its own constant, not
      // the follow-stream child's `shutdownTimeoutMs`) keeps a *forced* shutdown bounded end
      // to end; `enhancer.stop()` on a timeout aborts the pass the same way the outer
      // `finally` already does on every other exit path.
      //
      // The grace covers the closing pass too, not only one already in flight: a pass
      // started after the stop would otherwise get the full `timeoutMs`, up to three times.
      const closingEnhancer = enhancer;
      const close = async () => {
        await closingEnhancer.waitForIdle();
        return await runFinalEnhancementWithRetries(closingEnhancer);
      };
      let finalEnhancement: PassOutcome | undefined;
      if (forcedStop) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        finalEnhancement = await Promise.race([
          close(),
          new Promise<undefined>((resolveTimeout) => {
            graceTimer = setTimeout(() => resolveTimeout(undefined), Math.max(0, graceEnds - Date.now()));
          }),
        ]).finally(() => {
          // Whichever side lost the race leaves something pending: a timer still waiting to
          // fire, or (if the timer fired first) nothing, since clearTimeout on an already-
          // fired timer is a no-op. Clearing it either way stops it from outliving this
          // decision instead of leaving it to the next event-loop turn.
          if (graceTimer !== undefined) clearTimeout(graceTimer);
        });
        if (finalEnhancement === undefined) enhancer.stop();
      } else {
        finalEnhancement = await close();
      }
      if (finalEnhancement !== undefined) {
        const finished = finalEnhancement.status === "completed" || finalEnhancement.status === "not-ready";
        if (!finished) exitCode = 1;
        await finishNotes(notesSink, finished && !forcedStop ? "complete" : "stopped");
        // Exit 0 as well as a finished pass: any other exit has the host tell its user that the
        // notes failed, and the transcript is then what they have left. A pass can also finish
        // after an earlier one lost words for good.
        if (discardTranscript && finished && exitCode === 0 && enhancer.state.transcriptDropped) {
          console.error("Some of what was said never reached the notes.");
        } else if (discardTranscript && finished && exitCode === 0) {
          try {
            await sidecar.discard();
            transcriptDiscarded = true;
          } catch (error) {
            console.error(`Could not delete the transcript: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } else {
        await finishNotes(notesSink, "stopped");
        console.error(`Enhancement still running after ${DEFAULT_CONFIG.enhancement.shutdownGraceMs}ms; stopping without a final pass.`);
        // Mirrors the drainTimeout handler above: a shutdown that had to force a still-running
        // operation to stop is reported as a non-zero exit rather than swallowed.
        exitCode = 1;
      }
    }
    console.log(`${linkedSidecarFile === undefined && noteLinked ? "Meeting note linked" : "Meeting note left unchanged"}: ${note}`);
    if (sidecarComplete && !transcriptDiscarded) console.log(`Sidecar written: ${sidecarPath}`);
    return exitCode;
  } finally {
    // A capture that threw before its final pass still says so at the top of the notes.
    await finishNotes(notesSink, "stopped");
    // The host promised its user no transcript, so it has to be able to say that one was kept.
    if (discardTranscript && wordsHeard && !transcriptDiscarded) console.error(`transcript-kept: ${sidecarPath}`);
    // `dispose()`, not `stop()`: it is what ends the agent's own process (an ACP agent keeps
    // this one's event loop alive for as long as it runs) and deletes the agent's local
    // session, which holds meeting text (docs/AGENT-SESSION-PRIVACY.md). It stops the actor
    // too, so XState's referenced timers are released even when a teardown step threw.
    await enhancer?.dispose().catch((error: unknown) => {
      console.error(`Could not clean up the note-taking session: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Same reason, one layer out: the request socket keeps the event loop alive, so a
    // capture that threw would otherwise hang instead of exiting.
    closeApp?.();
    await closeNoteCraft();
  }
}

/** Waits for `work`, but no longer than `milliseconds`. */
async function within(milliseconds: number, work: Promise<unknown> | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds); })]);
  clearTimeout(timer);
}

async function runEnhance(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<number> {
  const noteArg = argumentValue(args, "--note");
  const transcriptArg = argumentValue(args, "--transcript");
  if (noteArg === undefined || transcriptArg === undefined) return usage("enhance requires --note and --transcript.");
  const tierArg = argumentValue(args, "--tier") ?? "link";
  if (tierArg !== "tick" && tierArg !== "link") return usage("--tier must be tick or link.");
  const tier: AgentTier = tierArg;
  const sinkArg = sinkKind(args);
  if (sinkArg === undefined) return usage(SINK_USAGE);
  const vault = resolve(argumentValue(args, "--vault") ?? process.cwd());
  const note = resolveFrom(vault, noteArg);
  const transcriptPath = resolveFrom(vault, transcriptArg);
  let transcriptText: string;
  try {
    transcriptText = await readFile(transcriptPath, "utf8");
  } catch (error) {
    console.error(`Cannot read transcript ${transcriptPath}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const dryRun = args.includes("--dry-run");
  const resolved = await createEnhanceRunner(
    note, vault, sinkArg, args, environment, dryRun, DEFAULT_CONFIG.enhancement.standaloneTimeoutMs,
  );
  if (!resolved.ok) {
    await closeNoteCraft();
    console.error(resolved.message);
    return 1;
  }
  const runner = resolved.runner;
  try {
    runner.appendTranscript(transcriptText);
    const outcome = await runner.enhanceNow(tier);
    if (outcome.status === "completed") {
      if (dryRun) console.log(JSON.stringify(outcome.sections, null, 2));
      else console.log(`AI sections ${outcome.written ? "written" : "unchanged"}: ${resolved.sinkDescribe}`);
      return 0;
    }
    return outcome.status === "requeued" ? 3 : 1;
  } finally {
    await runner.dispose();
    resolved.closeApp?.();
    await closeNoteCraft();
  }
}

type SelectAgentResult =
  // `closeApp` releases the request socket the LLM backend opened, and is absent for every
  // backend that never opened one. The agent itself cannot own it: `AgentClient.dispose` is
  // about the agent session, and the Claude and Codex backends must not grow a no-op for a
  // connection they do not have.
  | Readonly<{ ok: true; agent: AgentClient; closeApp?: () => void }>
  | Readonly<{ ok: false; message: string }>;

const LLM_PROVIDER_IDS: readonly LlmProviderId[] = ["openai", "anthropic", "ollama", "openai-compatible"];

const BACKEND_IDS = ["claude", "llm", "codex", "cursor", "acp"] as const;
type BackendId = (typeof BACKEND_IDS)[number];

function isBackendId(value: string): value is BackendId {
  return (BACKEND_IDS as readonly string[]).includes(value);
}

export type AcpLaunch =
  | Readonly<{ ok: true; command: string; args: readonly string[]; model?: string }>
  | Readonly<{ ok: false; message: string }>;

/**
 * What the Cursor and "another app" backends spawn, decided from the flags alone so a test
 * can check it without starting an agent. Both speak ACP over standard I/O; they differ only
 * in how the program is found. Cursor is found the way the Obsidian plugin finds it
 * (`detectCursorExecutable`, then `agent acp`). Another app has no default, because there is
 * no program to guess: `--acp-exe` is required and `--acp-args` is split on whitespace, as
 * the plugin's "Another app arguments" field is.
 *
 * Network ACP is not offered here. The plugin keys that agent's token by vault, and this
 * command has no vault identity to key it by.
 */
export function acpLaunchFromArgs(
  backend: "cursor" | "acp",
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): AcpLaunch {
  if (backend === "cursor") {
    const command = detectCursorExecutable(argumentValue(args, "--cursor-exe"), environment);
    if (command === undefined) {
      return { ok: false, message: "Could not find the Cursor command line tool. Install it, or pass --cursor-exe." };
    }
    if (!existsSync(command)) {
      return { ok: false, message: `The Cursor command line tool was not found at "${command}".` };
    }
    const model = nonBlank(argumentValue(args, "--cursor-model"));
    return { ok: true, command, args: ["acp"], ...(model === undefined ? {} : { model }) };
  }
  const configured = nonBlank(argumentValue(args, "--acp-exe") ?? environment.SHORTHAND_ACP_EXE);
  if (configured === undefined) {
    return { ok: false, message: "--backend acp needs --acp-exe." };
  }
  const command = resolve(configured);
  if (!existsSync(command)) {
    return { ok: false, message: `The ACP program was not found at "${command}".` };
  }
  const rawArgs = argumentValue(args, "--acp-args", true)?.trim() ?? "";
  const model = nonBlank(argumentValue(args, "--acp-model"));
  return {
    ok: true,
    command,
    args: rawArgs.length === 0 ? [] : rawArgs.split(/\s+/),
    ...(model === undefined ? {} : { model }),
  };
}

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function isLlmProviderId(value: string): value is LlmProviderId {
  return (LLM_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * The single place backend precedence is decided, so it cannot drift into three separately
 * maintained checks in runCapture, runEnhance and createEnhanceRunner.
 *
 * Order: `--agent-stub` wins over everything — it exists to make the Claude and LLM
 * backends unreachable in tests, and the e2e smoke test depends on that. Otherwise
 * `--backend` selects, defaulting to `claude`. `--claude` combined with `--backend llm`
 * is rejected rather than ignored: a user who passes both has a wrong mental model of what
 * `--backend` does, and silently honouring `--claude` would teach them it worked.
 *
 * Exported for testing (see runFinalEnhancementWithRetries below for the same reason).
 *
 * `connectApp` is injectable for the same reason: the LLM backend now requires a running
 * Shorthand app, and a test cannot start one. The default connects through the discovery
 * file under `environment`'s config directory rather than `process.env`'s, so a test that
 * redirects the config directory redirects this too — `runCli` already threads `environment`
 * everywhere else, and a default that ignored it would reach the real user's app.
 */
/**
 * `--claude-model` is the id `listClaudeModels` reported (an alias such as `sonnet` or
 * `opus[1m]`). Blank or absent leaves the Claude CLI on its own default, the way a blank
 * `--codex-model` and `--cursor-model` do.
 */
export function claudeClientOptions(args: readonly string[]): { model?: string; effort?: string } {
  const model = argumentValue(args, "--claude-model")?.trim();
  const effort = argumentValue(args, "--claude-effort")?.trim();
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export function codexClientOptions(args: readonly string[], environment: NodeJS.ProcessEnv) {
  const codexPathOverride = detectCodexExecutable(argumentValue(args, "--codex-exe"), environment);
  const model = resolveCodexModel(argumentValue(args, "--codex-model"), environment);
  const baseUrl = resolveCodexBaseUrl(argumentValue(args, "--codex-base-url"), environment);
  const modelReasoningEffort = argumentValue(args, "--codex-effort")?.trim();
  return {
    ...(codexPathOverride === undefined ? {} : { codexPathOverride }),
    ...(model === undefined ? {} : { model }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(modelReasoningEffort ? { modelReasoningEffort } : {}),
  };
}

export async function selectAgent(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  connectApp: () => Promise<AppClientLike> = () => ShorthandAppClient.connect({ environment }),
): Promise<SelectAgentResult> {
  const stubPath = argumentValue(args, "--agent-stub") ?? environment.HANDY_NOTES_AGENT_STUB;
  if (stubPath !== undefined) {
    return { ok: true, agent: new ExecutableAgentStub(resolveFrom(process.cwd(), stubPath)) };
  }
  const backendArg = argumentValue(args, "--backend") ?? "claude";
  if (!isBackendId(backendArg)) {
    throw new ArgumentError("--backend must be claude, llm, codex, cursor, or acp.");
  }
  if (backendArg === "claude") {
    return { ok: true, agent: new ClaudeAgentClient(claudeClientOptions(args)) };
  }
  if (backendArg === "cursor" || backendArg === "acp") {
    if (argumentValue(args, "--claude") !== undefined) {
      throw new ArgumentError(`--claude cannot be combined with --backend ${backendArg}; that backend never launches a Claude Code executable.`);
    }
    const launch = acpLaunchFromArgs(backendArg, args, environment);
    if (!launch.ok) return launch;
    return {
      ok: true,
      agent: new AcpAgentClient({
        transport: { type: "stdio", command: launch.command, args: launch.args },
        ...(launch.model === undefined ? {} : { model: launch.model }),
      }),
    };
  }
  if (backendArg === "codex") {
    if (argumentValue(args, "--claude") !== undefined) {
      throw new ArgumentError("--claude cannot be combined with --backend codex; the Codex backend never launches a Claude Code executable.");
    }
    return { ok: true, agent: new CodexAgentClient(codexClientOptions(args, environment)) };
  }
  if (argumentValue(args, "--claude") !== undefined) {
    throw new ArgumentError("--claude cannot be combined with --backend llm; the LLM backend never launches a Claude Code executable.");
  }
  const providerArg = argumentValue(args, "--llm-provider") ?? environment.HANDY_NOTES_LLM_PROVIDER;
  const modelArg = argumentValue(args, "--llm-model") ?? environment.HANDY_NOTES_LLM_MODEL;
  const baseUrlArg = argumentValue(args, "--llm-base-url") ?? environment.HANDY_NOTES_LLM_BASE_URL;
  if (providerArg === undefined || modelArg === undefined) {
    return { ok: false, message: "--backend llm needs --llm-provider and --llm-model." };
  }
  // A value outside the union is the same class of mistake as an unknown --backend, so it
  // gets the same treatment: usage text and exit 2, not a message about a run that started.
  if (!isLlmProviderId(providerArg)) {
    throw new ArgumentError("--llm-provider must be openai, anthropic, ollama, or openai-compatible.");
  }
  const profile: LlmProfile = {
    provider: providerArg,
    model: modelArg,
    ...(baseUrlArg === undefined ? {} : { base_url: baseUrlArg }),
  };
  // Before connecting, not after: the origin is what the slot is registered under, and a
  // base_url that names none is a settings mistake to report rather than a socket to open
  // and immediately close again.
  let origin: string;
  try {
    origin = llmEndpointOrigin(profile);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  let client: AppClientLike;
  try {
    client = await connectApp();
  } catch (error) {
    if (!(error instanceof AppUnavailableError)) throw error;
    return { ok: false, message: appUnavailableMessage(error) };
  }

  // No secret here or anywhere else in this process: the slot names which keyring entry the
  // app should attach, and `createAppFetch` is the only way out to the provider.
  const slot: AppCredentialSlot = { kind: "notes-llm", provider: providerArg, origin };
  try {
    return {
      ok: true,
      agent: new LlmAgentClient({ profile, fetch: createAppFetch(client, slot) }),
      closeApp: () => client.close(),
    };
  } catch (error) {
    // Routed through the same ok:false + console.error(message) path an unreachable app
    // takes, rather than rethrown, so runCli's catch-all (which reformats anything that is
    // not an ArgumentError) does not print a different message for the same class of
    // mistake. The socket goes with it; nothing else will ever close it.
    client.close();
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a user can do about an app that cannot serve requests.
 *
 * `protocol` keeps the client's own message on purpose: it means the app is NEWER than this
 * build, so "update Shorthand" would send the user the wrong way.
 */
function appUnavailableMessage(error: AppUnavailableError): string {
  if (error.reason === "not-running") return "Shorthand is not running. Open the Shorthand app, then retry.";
  if (error.reason === "too-old") return "Update Shorthand to 0.5.0 or newer.";
  return error.message;
}

type CreateEnhanceRunnerResult =
  // `closeApp` is selectAgent's, passed straight through: the runner disposes the agent, but
  // the request socket the agent borrows outlives it and belongs to whoever built it.
  | Readonly<{ ok: true; runner: EnhanceRunner; sink: NoteSink; sinkDescribe: string; closeApp?: () => void }>
  | Readonly<{ ok: false; message: string }>;

// `sink` arrives already validated by the caller (runCapture / runEnhance both check
// --sink and exit 2 via usage() before calling this) so an invalid value is structurally
// unreachable here, rather than merely prevented by convention — see the Fix 4 note in
// the whole-branch review this responds to.
//
// `timeoutMs` arrives as a parameter rather than being resolved in here, because this helper
// is shared by both commands and has no way to tell which one called it. Each caller resolves
// its own default before calling — runCapture passes DEFAULT_CONFIG.enhancement.timeoutMs (a
// live pass bounded by the meeting in progress), runEnhance passes
// DEFAULT_CONFIG.enhancement.standaloneTimeoutMs (the one-shot pass with nothing waiting on
// it) — and HANDY_NOTES_AGENT_TIMEOUT_MS still overrides whichever default was passed in.
//
// Exported for testing (see selectAgent's comment above for the same reason).
/** The stderr line that names the notes, read by the Shorthand app: `notes-title: 2026-11-25 - Q1 pricing review`. */
export const NOTES_TITLE_PREFIX = "notes-title: ";

export async function createEnhanceRunner(
  note: string,
  vault: string,
  sink: SinkKind,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  dryRun: boolean,
  timeoutMs: number,
  /** Set by `capture`: tells the agent when the session began, and dates the notes' name. */
  startedAt?: Date,
): Promise<CreateEnhanceRunnerResult> {
  // `--guidance-file`: the person's own note-taking prompt, in place of the built-in one.
  // Read before the agent is built, so a missing file leaves nothing open behind it.
  const guidanceFile = argumentValue(args, "--guidance-file");
  let guidance: string | undefined;
  if (guidanceFile !== undefined) {
    try {
      guidance = await readFile(resolveFrom(process.cwd(), guidanceFile), "utf8");
    } catch (error) {
      return { ok: false, message: `Could not read the note-taking prompt ${guidanceFile}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const selected = await selectAgent(args, environment);
  if (!selected.ok) return { ok: false, message: selected.message };
  const agent = selected.agent;
  const closeApp = selected.closeApp;
  let resolvedSink: NoteSink;
  if (sink === "google") {
    // Loaded dynamically, not as a top-level import: src/google/docs-client.ts pulls in
    // googleapis by value, and a static import here would load that for every CLI
    // invocation — init-note, read-block, set-sections, and capture/enhance even with the
    // default --sink markdown — bloating dist/shorthand-notes.mjs from ~700KB to ~32MB.
    const { resolveGoogleDocsSink } = await import("shorthand-core/google");
    const resolved = await resolveGoogleDocsSink(note, environment, {
      ...googleDocumentOptions(args),
      ...(startedAt === undefined ? {} : { startedAt }),
      // A line the host reads to rename what it shows for the notes (the Shorthand app
      // renames a doc made for one meeting, and its overlay link). The prefix is fixed.
      onRenamed: (name) => console.error(`${NOTES_TITLE_PREFIX}${name}`),
    });
    if (!resolved.ok) {
      // The agent was built first, so the request socket is already open on this path and
      // there is no runner about to be returned that would carry it out to a caller.
      closeApp?.();
      return { ok: false, message: resolved.message };
    }
    resolvedSink = resolved.sink;
  } else if (sink === "notecraft") {
    const { resolveNoteCraftSink } = await import("shorthand-core/notecraft");
    const resolved = await resolveNoteCraftSink(note, environment, {
      api: await noteCraft(args, environment),
      ...noteCraftSection(args),
      ...(startedAt === undefined ? {} : { startedAt }),
      onRenamed: (name) => console.error(`${NOTES_TITLE_PREFIX}${name}`),
    });
    if (!resolved.ok) {
      closeApp?.();
      return { ok: false, message: resolved.message };
    }
    resolvedSink = resolved.sink;
  } else {
    resolvedSink = new MarkdownNoteSink({ notePath: note, vaultRoot: vault });
  }
  const claudeOverride = argumentValue(args, "--claude");
  const claudeExecutable = detectClaudeExecutable(claudeOverride, environment);
  return {
    ok: true,
    sink: resolvedSink,
    sinkDescribe: resolvedSink.describe,
    ...(closeApp === undefined ? {} : { closeApp }),
    runner: new EnhanceRunner({
      sink: resolvedSink,
      agent,
      // Which defaults this overrides and which it deliberately leaves at the runner's own
      // fallback (maxRequeuedCharacters, maxRequeuesPerDelta, maxConsecutiveReadFailures):
      // docs/ENHANCEMENT-LIMITS.md.
      minNewChars: DEFAULT_CONFIG.thresholds.enhancementNewCharacters,
      minIntervalMs: DEFAULT_CONFIG.thresholds.enhancementIntervalMs,
      maxDurationMs: environmentNumber(environment.HANDY_NOTES_MAX_DURATION_MS, DEFAULT_CONFIG.enhancement.maxDurationMs),
      timeoutMs: environmentNumber(environment.HANDY_NOTES_AGENT_TIMEOUT_MS, timeoutMs),
      maxTurns: DEFAULT_CONFIG.enhancement.maxTurns,
      dryRun,
      ...(startedAt === undefined ? {} : { startedAt }),
      // An empty file falls back to the built-in prompt (resolveGuidance in the runner).
      ...(guidance === undefined ? {} : { guidance }),
      // `--assisted-notes`: the recording is one person thinking out loud (Shorthand's
      // Assisted notes mode), so the agent gets the assisted-notes guidance, not the
      // meeting guidance.
      ...(args.includes("--assisted-notes") ? { mode: "assisted-notes" as const } : {}),
      ...(claudeExecutable === undefined
        ? {}
        : { pathToClaudeCodeExecutable: claudeExecutable }),
      onStatus: ({ message }) => console.error(message),
    }),
  };
}

export async function runFinalEnhancementWithRetries(
  runner: Pick<EnhanceRunner, "enhanceNow">,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds)),
): Promise<PassOutcome> {
  const backoffMs = [200, 500];
  let outcome = await runner.enhanceNow("link");
  for (const defaultDelayMs of backoffMs) {
    if (outcome.status !== "requeued" && outcome.status !== "timed-out") return outcome;
    // A target that named its own backoff (a held lock, a `429` Retry-After) knows
    // better than a fixed ladder; the ladder is only the fallback.
    const requested = outcome.status === "requeued" ? outcome.retryAfterMs : undefined;
    await sleep(requested ?? defaultDelayMs);
    outcome = await runner.enhanceNow("link");
  }
  return outcome;
}

function environmentNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function initializeNote(args: readonly string[]): Promise<number> {
  const vaultArg = argumentValue(args, "--vault");
  const noteArg = argumentValue(args, "--note");
  if (vaultArg === undefined || noteArg === undefined) return usage("init-note requires --vault and --note.");
  const vault = resolve(vaultArg);
  const note = resolveFrom(vault, noteArg);
  const now = new Date();
  const sidecar = resolveFrom(vault, argumentValue(args, "--sidecar") ?? join(DEFAULT_CONFIG.sidecarDirectory, timestampName(now)));
  if (pathsEqual(note, sidecar)) {
    console.error("--sidecar must not resolve to the meeting note path.");
    return 1;
  }
  const relativeSidecar = relative(vault, sidecar).replaceAll("\\", "/").replace(/\.md$/i, "");
  const defaultTitle = basename(note, extname(note));
  const scaffold = buildNoteScaffold({
    captureTimestamp: localIsoTimestamp(now),
    transcriptWikilink: relativeSidecar,
    title: argumentValue(args, "--title") ?? defaultTitle,
    sections: DEFAULT_CONFIG.templateSections,
  });
  if (!scaffold.ok) {
    console.error(scaffold.error.message);
    return 1;
  }
  try {
    await mkdir(dirname(note), { recursive: true });
    await writeFile(note, scaffold.value, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    console.error(`Cannot create meeting note ${note}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`Meeting note initialized: ${note}`);
  console.log(`Transcript link: ${sidecar}`);
  return 0;
}

async function readBlock(args: readonly string[]): Promise<number> {
  const noteArg = argumentValue(args, "--note");
  if (noteArg === undefined) return usage("read-block requires --note.");
  const vault = resolve(argumentValue(args, "--vault") ?? process.cwd());
  const note = resolveFrom(vault, noteArg);
  const result = await readCurrentBlock(note);
  if (!result.ok) {
    console.error(result.error.message);
    return 1;
  }
  console.log(JSON.stringify({ body: result.value.body, sha256: result.value.hash }));
  return 0;
}

async function setSections(args: readonly string[]): Promise<number> {
  const noteArg = argumentValue(args, "--note");
  const jsonArg = argumentValue(args, "--json");
  if (noteArg === undefined || jsonArg === undefined) return usage("set-sections requires --note and --json.");
  const expectedHash = argumentValue(args, "--expect-hash");
  const force = args.includes("--force");
  if (expectedHash === undefined && !force) return usage("set-sections requires --expect-hash <sha256>; use --force for an unconditional read-now-write-now update.");
  if (expectedHash !== undefined && force) return usage("Use either --expect-hash or --force, not both.");
  if (expectedHash !== undefined && !/^[a-f\d]{64}$/i.test(expectedHash)) return usage("--expect-hash must be a 64-character sha256 value.");
  const vault = resolve(argumentValue(args, "--vault") ?? process.cwd());
  const note = resolveFrom(vault, noteArg);
  let sections: readonly Section[];
  try {
    const candidate: unknown = JSON.parse(await readFile(resolve(jsonArg), "utf8"));
    if (!Array.isArray(candidate) || !candidate.every((item): item is Section => (
      typeof item === "object" && item !== null
      && typeof (item as Record<string, unknown>).heading === "string"
      && typeof (item as Record<string, unknown>).markdown === "string"
    ))) throw new Error("JSON must be an array of {heading, markdown} string objects.");
    sections = candidate;
  } catch (error) {
    console.error(`Cannot read sections JSON: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let writeHash = expectedHash?.toLowerCase();
  if (writeHash === undefined) {
    const observed = await readCurrentBlock(note);
    if (!observed.ok) {
      console.error(observed.error.message);
      return 1;
    }
    writeHash = observed.value.hash;
  }
  const result = await writeSections(note, sections, writeHash);
  if (result.status === "error") {
    console.error(result.error.message);
    return 1;
  }
  if (result.status === "stale") {
    console.error("The AI block changed before it could be written; retry set-sections.");
    return 3;
  }
  if (result.status === "retry") {
    console.error(`The note could not be updated safely (${result.reason}); retry set-sections.`);
    return 3;
  }
  if (result.status === "note-locked") {
    console.error(`The note remained locked after ${result.attempts} rename attempts; retry set-sections.`);
    return 3;
  }
  console.log(result.status === "written" ? `AI sections written: ${note}` : `AI sections unchanged: ${note}`);
  return 0;
}

function pathsEqual(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function localIsoTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffset = Math.abs(offsetMinutes);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(resolve(entryPath)).href) {
  try {
    process.exitCode = await runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
