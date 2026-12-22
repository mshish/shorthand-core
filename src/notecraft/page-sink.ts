import { createHash } from "node:crypto";
import type { Section } from "../note/markers.js";
import { captureStatusLines, isoDate, weekdayDate, type CaptureStatus } from "../note/capture-status.js";
import {
  busySinkError,
  sinkError,
  type NoteCaptureOutcome,
  type NoteSink,
  type SinkError,
  type SinkReadResult,
  type SinkWriteResult,
} from "../note/sink.js";
import { NOTECRAFT_MARKDOWN_FORMAT, type NoteCraftApi, type NoteCraftPage } from "./api.js";
import type { NoteCraftError, NoteCraftResult } from "./mcp-client.js";
import { parsePage, renderPage } from "./page-markdown.js";

export type NoteCraftNoteSinkOptions = Readonly<{
  api: NoteCraftApi;
  /** The notes page, as NoteCraft named it when it made the page. */
  pagePath: string;
  describe?: string;
  /** When the capture started: the status line's date and start time, and the date a title leads with. */
  startedAt?: Date;
  /** How the name leads: the date (default), or the weekday and day of month, for weekly sections. */
  titleStyle?: "date" | "weekday";
  /** Rename the page when the agent names the meeting. On by default. */
  renamePage?: boolean;
  /** Called with the full name (date first) each time the agent names or renames the meeting. */
  onRenamed?: (name: string) => void;
  /** Injectable for tests. */
  now?: () => Date;
  locale?: string;
  timeZone?: string;
}>;

/**
 * The NoteCraft `NoteSink`: one Markdown page in a NoteCraft notebook that holds only
 * Shorthand's notes, the way a Google Docs notes tab does. It talks to NoteCraft through its
 * engine commands (`page.load`, `page.save`), so the window, if open, shows each pass as it
 * lands, and a save NoteCraft refuses because the page moved comes back as `stale`.
 *
 * No `agentContext`: NoteCraft's notebooks are not a vault the agent should browse.
 */
export class NoteCraftNoteSink implements NoteSink {
  // Declared but never assigned, as on the Google Docs sink: the field has to exist for
  // `sink.agentContext` to typecheck, and this sink offers none.
  readonly agentContext?: { cwd: string };
  readonly describe: string;
  /** NoteCraft's Markdown has no callouts, highlights or date chips, so the prompt leaves them out. */
  readonly noteFormat = "notecraft" as const;
  readonly #api: NoteCraftApi;
  readonly #pagePath: string;
  readonly #startedAt: Date;
  readonly #renamePage: boolean;
  readonly #titleStyle: "date" | "weekday";
  readonly #onRenamed: ((name: string) => void) | undefined;
  readonly #now: () => Date;
  readonly #locale: string | undefined;
  readonly #timeZone: string | undefined;
  /** Set by `begin`: a standalone `enhance` never calls it and so writes no status lines. */
  #status: CaptureStatus | undefined;
  #name: string | undefined;

  constructor(options: NoteCraftNoteSinkOptions) {
    this.#api = options.api;
    this.#pagePath = options.pagePath;
    this.describe = options.describe ?? `NoteCraft page ${options.pagePath}`;
    this.#now = options.now ?? (() => new Date());
    this.#startedAt = options.startedAt ?? this.#now();
    this.#renamePage = options.renamePage ?? true;
    this.#titleStyle = options.titleStyle ?? "date";
    this.#onRenamed = options.onRenamed;
    this.#locale = options.locale;
    this.#timeZone = options.timeZone;
  }

  /** The page this sink writes. */
  get pagePath(): string {
    return this.#pagePath;
  }

  /** Shows "Taking notes" above the notes as the capture starts. */
  async begin(): Promise<void> {
    this.#status = { state: "running", updatedAt: this.#now() };
    await this.#rewriteStatus();
  }

  /** Swaps the status line for "Notes complete" or "Notes stopped early", with the length. */
  async finish(outcome: NoteCaptureOutcome): Promise<void> {
    if (this.#status === undefined) return;
    this.#status = { state: outcome, endedAt: this.#now() };
    await this.#rewriteStatus();
  }

  /**
   * Names the page "2026-12-11 - Q1 pricing review": the date first, so pages sort by day. In a
   * weekly section, "Fri 12-11 - Q1 pricing review", as the Google Docs weekly doc names its tabs.
   */
  async setTitle(title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed.length === 0) return;
    const lead = this.#titleStyle === "weekday" ? weekdayDate(this.#startedAt, this.#timeZone) : isoDate(this.#startedAt, this.#timeZone);
    const name = `${lead} - ${trimmed}`;
    if (name === this.#name) return;
    if (this.#renamePage) {
      // NoteCraft keeps a renamed page's folder, so the path this sink holds stays good.
      const result = await this.#api.setTitle(this.#pagePath, name);
      if (!result.ok) throw new Error(result.error.message);
    }
    this.#name = name;
    this.#onRenamed?.(name);
  }

  async read(): Promise<SinkReadResult> {
    const page = await this.#load();
    if (!page.ok) return page;
    return { ok: true, value: { sections: parsePage(page.value.body), userNotes: "", revision: revisionOf(page.value.body) } };
  }

  async write(sections: readonly Section[], expectedRevision: string): Promise<SinkWriteResult> {
    // A blank heading would render as "## " with nothing after it, which reads back as no
    // heading at all, so the section would merge into the one above it on the next read.
    if (sections.some((section) => section.heading.trim().length === 0)) {
      return { status: "error", error: sinkError("invalid-content", "Section heading must not be empty") };
    }
    const page = await this.#load();
    // A busy page is retried by core; reported as an error, the write would be dropped.
    if (!page.ok) return page.error.code === "busy" ? { status: "busy" } : { status: "error", error: page.error };
    const current = page.value.body;
    // Stale outranks equality (docs/CONTRACT.md §2.2).
    if (revisionOf(current) !== expectedRevision) return { status: "stale" };
    // Both sides go through the same parse, so whitespace the render settles never reads
    // as a change, and the status lines, which sit outside every section, are left out.
    if (sectionsKey(parsePage(renderPage(sections))) === sectionsKey(parsePage(current))) {
      return { status: "unchanged", revision: expectedRevision };
    }
    // The notes changed, so the status line's "Updated" time moves with them.
    if (this.#status?.state === "running") this.#status = { state: "running", updatedAt: this.#now() };
    const body = renderPage(sections, this.#preamble());
    const saved = await this.#api.savePage(this.#pagePath, body, current);
    if (!saved.ok) return writeResultFor(saved.error);
    return { status: "written", revision: revisionOf(body) };
  }

  /**
   * Rewrites the page with the current status lines over the notes it already holds.
   * Best effort: the notes are what matter, so a failure here is reported and dropped.
   */
  async #rewriteStatus(): Promise<void> {
    const page = await this.#load();
    if (!page.ok) throw new Error(page.error.message);
    const body = renderPage(parsePage(page.value.body), this.#preamble());
    if (body === page.value.body) return;
    const saved = await this.#api.savePage(this.#pagePath, body, page.value.body);
    if (!saved.ok) throw new Error(saved.error.message);
  }

  async #load(): Promise<{ ok: true; value: NoteCraftPage } | { ok: false; error: SinkError }> {
    const result: NoteCraftResult<NoteCraftPage> = await this.#api.loadPage(this.#pagePath);
    if (!result.ok) return { ok: false, error: sinkErrorFor(result.error) };
    // An HTML page's body is HTML: written as Markdown sections, it would come back mangled.
    if (result.value.format !== NOTECRAFT_MARKDOWN_FORMAT) {
      return { ok: false, error: sinkError("invalid-target", `${this.#pagePath} is a ${result.value.format || "non-Markdown"} page; Shorthand writes Markdown pages only.`) };
    }
    return { ok: true, value: result.value };
  }

  #preamble(): readonly string[] {
    return captureStatusLines(this.#status, this.#startedAt, { locale: this.#locale, timeZone: this.#timeZone });
  }
}

/** Opaque to core; a hash of the body NoteCraft holds, so any change to the page moves it. */
function revisionOf(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function sectionsKey(sections: readonly Section[]): string {
  return JSON.stringify(sections.map((section) => [section.heading, section.markdown]));
}

function sinkErrorFor(error: NoteCraftError): SinkError {
  switch (error.kind) {
    case "not-found":
      return sinkError("not-found", error.message, error.cause);
    case "read-only":
      return sinkError("forbidden", error.message, error.cause);
    case "busy":
      return busySinkError(error.message, undefined, error.cause);
    case "conflict":
      // Only a save can conflict; a read that somehow reports one is retried like a busy page.
      return busySinkError(error.message, undefined, error.cause);
    case "refused":
      return sinkError("invalid-content", error.message, error.cause);
    case "transport":
      return sinkError("transport", error.message, error.cause);
  }
}

function writeResultFor(error: NoteCraftError): SinkWriteResult {
  if (error.kind === "conflict") return { status: "stale" };
  if (error.kind === "busy") return { status: "busy" };
  return { status: "error", error: sinkErrorFor(error) };
}
