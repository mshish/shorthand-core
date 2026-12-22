import { spawn, type ChildProcess } from "node:child_process";
import { Utf8LineReader } from "../ndjson.js";

/**
 * A client for NoteCraft's own MCP server, `notecraft-cli mcp`, run headless: no window, just
 * the notebooks folder on disk. NoteCraft is a separate app (AlienTechSoftware/notecraft), so
 * core never links its code or touches its files directly; every change goes through the same
 * engine commands NoteCraft's window runs, which keeps its page format, versions and folder
 * rules NoteCraft's own business.
 *
 * Only the `execute` tool is used. `write_page` cannot pass `page.save`'s `expected_body`, and
 * that compare-and-save is the whole of the sink's concurrency story.
 *
 * The server is started on the first call and again after it dies, so a NoteCraft update or a
 * crashed server mid-meeting costs one failed pass, not the rest of the capture.
 */

/** The MCP revision `notecraft-cli mcp` speaks (docs/mcp.md in NoteCraft). */
export const NOTECRAFT_MCP_PROTOCOL = "2025-06-18";

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 2_000;
const STDERR_TAIL_LINES = 8;

export type NoteCraftErrorKind =
  /** `page.save` refused because the body moved since `expected_body` was read. */
  | "conflict"
  | "not-found"
  /** The page is locked read-only in NoteCraft. */
  | "read-only"
  /** NoteCraft's own writer lock could not be had; the same call may be retried. */
  | "busy"
  /** NoteCraft understood the call and refused it for any other reason. */
  | "refused"
  /** The server could not be started, died, timed out, or spoke something other than MCP. */
  | "transport";

export type NoteCraftError = Readonly<{ kind: NoteCraftErrorKind; message: string; cause?: unknown }>;

export type NoteCraftResult<T> = { ok: true; value: T } | { ok: false; error: NoteCraftError };

/** Runs one NoteCraft engine command by id and answers with its result text. */
export interface NoteCraftCommandRunner {
  execute(command: string, params: Readonly<Record<string, string>>): Promise<NoteCraftResult<string>>;
  close(): Promise<void>;
}

export type NoteCraftMcpClientOptions = Readonly<{
  /** The `notecraft-cli` program. Default: `NOTECRAFT_CLI`, else `notecraft-cli` on PATH. */
  executable?: string;
  /** NoteCraft's notebooks folder. Left out, NoteCraft opens the one its own settings name. */
  notebooksFolder?: string;
  environment?: NodeJS.ProcessEnv;
  callTimeoutMs?: number;
  /** Test seam. */
  spawnFn?: typeof spawn;
  clientVersion?: string;
}>;

/** The program to run: the host's choice, then `NOTECRAFT_CLI`, then the bare name on PATH. */
export function noteCraftExecutable(executable: string | undefined, environment: NodeJS.ProcessEnv = process.env): string {
  const chosen = executable?.trim();
  if (chosen !== undefined && chosen.length > 0) return chosen;
  const fromEnvironment = environment.NOTECRAFT_CLI?.trim();
  if (fromEnvironment !== undefined && fromEnvironment.length > 0) return fromEnvironment;
  return "notecraft-cli";
}

type Pending = Readonly<{
  resolve: (value: unknown) => void;
  reject: (error: NoteCraftError) => void;
  timer: ReturnType<typeof setTimeout>;
}>;

type Server = {
  child: ChildProcess;
  pending: Map<number, Pending>;
  stderrTail: string[];
  /** Settles when the child has exited, whatever the reason. */
  exited: Promise<void>;
  dead: NoteCraftError | undefined;
};

export class NoteCraftMcpClient implements NoteCraftCommandRunner {
  readonly #executable: string;
  readonly #args: readonly string[];
  readonly #environment: NodeJS.ProcessEnv;
  readonly #timeoutMs: number;
  readonly #spawn: typeof spawn;
  readonly #clientVersion: string;
  #server: Server | undefined;
  /** The handshake for `#server`, shared by every call that arrives while it runs. */
  #ready: Promise<NoteCraftResult<Server>> | undefined;
  #nextId = 1;
  #closed = false;

  constructor(options: NoteCraftMcpClientOptions = {}) {
    this.#environment = options.environment ?? process.env;
    this.#executable = noteCraftExecutable(options.executable, this.#environment);
    const folder = options.notebooksFolder?.trim();
    this.#args = folder === undefined || folder.length === 0 ? ["mcp"] : ["mcp", "--notebooks", folder];
    this.#timeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#spawn = options.spawnFn ?? spawn;
    this.#clientVersion = options.clientVersion ?? "0";
  }

  /** What is run, for messages: `notecraft-cli mcp --notebooks …`. */
  get describe(): string {
    return [this.#executable, ...this.#args].join(" ");
  }

  async execute(command: string, params: Readonly<Record<string, string>>): Promise<NoteCraftResult<string>> {
    if (this.#closed) return { ok: false, error: { kind: "transport", message: "The NoteCraft connection is closed." } };
    const ready = await this.#ensureServer();
    if (!ready.ok) return ready;
    let result: unknown;
    try {
      result = await this.#request(ready.value, "tools/call", { name: "execute", arguments: { command, params } });
    } catch (error) {
      return { ok: false, error: error as NoteCraftError };
    }
    return toolResult(result);
  }

  /** Ends the server: stdin closes, so it exits by itself; a server that lingers is killed. */
  async close(): Promise<void> {
    this.#closed = true;
    const server = this.#server;
    this.#server = undefined;
    this.#ready = undefined;
    if (server === undefined || server.dead !== undefined) return;
    server.child.stdin?.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lingered = await Promise.race([
      server.exited.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), CLOSE_GRACE_MS); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (lingered) server.child.kill();
  }

  #ensureServer(): Promise<NoteCraftResult<Server>> {
    if (this.#server !== undefined && this.#server.dead === undefined && this.#ready !== undefined) return this.#ready;
    this.#ready = this.#start();
    return this.#ready;
  }

  async #start(): Promise<NoteCraftResult<Server>> {
    let child: ChildProcess;
    try {
      child = this.#spawn(this.#executable, [...this.#args], {
        env: this.#environment,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      return { ok: false, error: this.#startFailure(error) };
    }
    let markExited: () => void = () => {};
    const server: Server = {
      child,
      pending: new Map(),
      stderrTail: [],
      exited: new Promise<void>((resolve) => { markExited = resolve; }),
      dead: undefined,
    };
    this.#server = server;
    const fail = (error: NoteCraftError) => {
      if (server.dead !== undefined) return;
      server.dead = error;
      for (const [, pending] of server.pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      server.pending.clear();
    };
    const lines = new Utf8LineReader((line) => this.#onLine(server, line));
    child.stdout?.on("data", (chunk: Buffer) => lines.push(chunk));
    child.stdout?.on("end", () => lines.end());
    const stderr = new Utf8LineReader((line) => {
      if (line.trim().length === 0) return;
      server.stderrTail.push(line);
      if (server.stderrTail.length > STDERR_TAIL_LINES) server.stderrTail.shift();
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stderr?.on("end", () => stderr.end());
    // A closed pipe after the child died is reported by "exit"; this keeps it from
    // surfacing as an unhandled stream error instead.
    child.stdin?.on("error", () => {});
    child.on("error", (error) => {
      fail(this.#startFailure(error));
      markExited();
    });
    child.on("exit", (code, signal) => {
      const reason = server.stderrTail.at(-1)
        ?? (signal !== null ? `stopped by ${signal}` : `exited with code ${code ?? "unknown"}`);
      fail({ kind: "transport", message: `NoteCraft's MCP server stopped: ${reason}` });
      markExited();
    });

    try {
      const initialized = await this.#request(server, "initialize", {
        protocolVersion: NOTECRAFT_MCP_PROTOCOL,
        capabilities: {},
        clientInfo: { name: "shorthand-notes", version: this.#clientVersion },
      });
      if (!isRecord(initialized) || typeof initialized.protocolVersion !== "string") {
        child.kill();
        return { ok: false, error: { kind: "transport", message: `${this.describe} did not answer like an MCP server.` } };
      }
      this.#send(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (error) {
      child.kill();
      return { ok: false, error: error as NoteCraftError };
    }
    return { ok: true, value: server };
  }

  #startFailure(error: unknown): NoteCraftError {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
    if (code === "ENOENT") {
      return {
        kind: "transport",
        message: `NoteCraft's command-line tool (${this.#executable}) was not found. Install NoteCraft, or say where notecraft-cli is.`,
        cause: error,
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "transport", message: `Could not start ${this.#executable}: ${detail}`, cause: error };
  }

  #request(server: Server, method: string, params: unknown): Promise<unknown> {
    if (server.dead !== undefined) return Promise.reject(server.dead);
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        server.pending.delete(id);
        reject({ kind: "transport", message: `NoteCraft did not answer ${method} within ${Math.round(this.#timeoutMs / 1000)} seconds.` } satisfies NoteCraftError);
      }, this.#timeoutMs);
      server.pending.set(id, { resolve, reject, timer });
      this.#send(server, { jsonrpc: "2.0", id, method, params });
    });
  }

  #send(server: Server, message: unknown): void {
    server.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  #onLine(server: Server, line: string): void {
    if (line.trim().length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The server promises stdout is protocol only; anything else is noise, not a reply.
      return;
    }
    if (!isRecord(message) || typeof message.id !== "number") return;
    const pending = server.pending.get(message.id);
    if (pending === undefined) return;
    server.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      const text = typeof message.error.message === "string" ? message.error.message : "unknown error";
      pending.reject({ kind: "transport", message: `NoteCraft refused the request: ${text}` });
      return;
    }
    pending.resolve(message.result);
  }
}

/**
 * A `tools/call` result as the sink needs it. A tool that could not do its job is an
 * `isError` result with the reason as text (NoteCraft's docs/mcp.md), so the reason is what
 * the error kind is read from.
 */
function toolResult(result: unknown): NoteCraftResult<string> {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return { ok: false, error: { kind: "transport", message: "NoteCraft answered a tool call without content." } };
  }
  const text = result.content
    .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
  if (result.isError === true) return { ok: false, error: { kind: classifyToolError(text), message: text } };
  return { ok: true, value: text };
}

/**
 * NoteCraft reports errors as prose, so the kind is read from the wording its engine uses
 * (crates/store/src/error.rs and page.rs). An unrecognised message is `refused`: a real
 * failure, never retried as if it were a race.
 */
export function classifyToolError(message: string): NoteCraftErrorKind {
  const text = message.toLowerCase();
  if (text.includes("changed in another window or on disk")) return "conflict";
  if (text.startsWith("not found") || text.includes("is not a page")) return "not-found";
  if (text.includes("read only") || text.includes("read-only")) return "read-only";
  if (text.includes("writer is unavailable") || text.includes("writers are unavailable")) return "busy";
  return "refused";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
