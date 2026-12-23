import { CALLOUT_FILLS, renderSections, type CalloutType, type RenderedSections, type RgbColor } from "./renderer.js";
import { findTab, isBlankCell, tablesOf, type TabWriteResult, writeTab } from "./tab-writer.js";
import { isTransientDocsError, type DocsApiError, type DocsBlock, type DocsParagraph, type DocsTab, type DocsTable, type GoogleDocsApi } from "./docs-client.js";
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

export const GOOGLE_DOCS_SCOPE = "https://www.googleapis.com/auth/drive.file";

/** "2026-11-30 - Title", or "Mon 11-30 - Title" for a tab already under its week. */
export type TabTitleStyle = "date" | "weekday";

export type GoogleDocsNoteSinkOptions = Readonly<{
  documentId: string;
  tabId: string;
  api: GoogleDocsApi;
  describe?: string;
  /** When the capture started: the status line's date and start time, and the date a title leads with. */
  startedAt?: Date;
  /** Rename the notes tab when the agent names the meeting. Off for a doc made for one meeting, whose file name the host owns. */
  renameTab?: boolean;
  /** How the name leads: the date (default), or the weekday and day of month. */
  tabTitleStyle?: TabTitleStyle;
  /** Called with the full name (date first) each time the agent names or renames the meeting. */
  onRenamed?: (name: string) => void;
  /** Injectable for tests. */
  now?: () => Date;
  locale?: string;
  timeZone?: string;
}>;

export { SHORTHAND_SITE_URL } from "../note/capture-status.js";

/**
 * The Google Docs `NoteSink`: an AI-owned tab inside a shared Doc, addressed
 * by `tabId` (never by position — tabs can be reordered by a human at any
 * time). No `agentContext` is ever set: the spec's "Explicitly out of scope"
 * and `docs/CONTRACT.md` §2.4 agree that an API sink has no vault to offer.
 */
export class GoogleDocsNoteSink implements NoteSink {
  // Declared but never assigned: an API sink has no vault to offer (see the
  // class doc comment), so this always reads as undefined — but the field
  // must exist on the class for `sink.agentContext` to typecheck at all.
  readonly agentContext?: { cwd: string };
  readonly describe: string;
  /** Google Docs shows only what `renderer.ts` converts, so the prompt asks for that subset. */
  readonly noteFormat = "google-docs" as const;
  readonly #documentId: string;
  readonly #tabId: string;
  readonly #api: GoogleDocsApi;
  readonly #startedAt: Date;
  readonly #renameTab: boolean;
  readonly #tabTitleStyle: TabTitleStyle;
  readonly #onRenamed: ((name: string) => void) | undefined;
  readonly #now: () => Date;
  readonly #locale: string | undefined;
  readonly #timeZone: string | undefined;
  /** Set by `begin`: a standalone `enhance` never calls it and so writes no status lines. */
  #status: CaptureStatus | undefined;
  #name: string | undefined;
  /**
   * Notes with tables that may be in the tab with their cells still empty (see `writeTab`),
   * newest first. More than one when a write got no answer, so either it or the one before
   * it is what the tab holds. `#sectionsOf` uses them, and only while the tables are blank.
   */
  #unfinished: readonly (readonly Section[])[] = [];
  /** Counts rewrites, so one that a timed-out pass left running can tell it is not the latest. */
  #writes = 0;

  constructor(options: GoogleDocsNoteSinkOptions) {
    this.#documentId = options.documentId;
    this.#tabId = options.tabId;
    this.#api = options.api;
    this.describe = options.describe ?? `Google Doc ${options.documentId} (tab ${options.tabId})`;
    this.#now = options.now ?? (() => new Date());
    this.#startedAt = options.startedAt ?? this.#now();
    this.#renameTab = options.renameTab ?? true;
    this.#tabTitleStyle = options.tabTitleStyle ?? "date";
    this.#onRenamed = options.onRenamed;
    this.#locale = options.locale;
    this.#timeZone = options.timeZone;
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

  /** Names the notes "2026-11-25 - Q1 pricing review": the date first, so they sort by day. */
  async setTitle(title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed.length === 0) return;
    const lead = this.#tabTitleStyle === "weekday"
      ? weekdayDate(this.#startedAt, this.#timeZone)
      : isoDate(this.#startedAt, this.#timeZone);
    const name = `${lead} - ${trimmed}`;
    if (name === this.#name) return;
    if (this.#renameTab) {
      const result = await this.#api.batchUpdate(this.#documentId, [
        { updateDocumentTabProperties: { tabProperties: { tabId: this.#tabId, title: name }, fields: "title" } },
      ]);
      if (!result.ok) throw new Error(result.error.message);
    }
    this.#name = name;
    this.#onRenamed?.(name);
  }

  async read(): Promise<SinkReadResult> {
    const result = await this.#api.getDocument(this.#documentId);
    if (!result.ok) return { ok: false, error: readErrorFor(result.error) };
    const tab = findTab(result.value.tabs, this.#tabId);
    if (tab === undefined) {
      return { ok: false, error: sinkError("invalid-target", `Tab ${this.#tabId} not found in document ${this.#documentId}`) };
    }
    return { ok: true, value: { sections: this.#sectionsOf(tab), userNotes: "", revision: result.value.revisionId } };
  }

  async write(sections: readonly Section[], expectedRevision: string): Promise<SinkWriteResult> {
    // A blank heading can't be represented as a Docs paragraph that
    // parseTabToSections could ever recover a section boundary from (its
    // section detection is a level-one or level-two heading, not text content),
    // so refuse it here rather than silently rendering an empty title.
    const blankHeading = sections.find((section) => section.heading.trim().length === 0);
    if (blankHeading !== undefined) {
      return { status: "error", error: sinkError("invalid-content", "Section heading must not be empty") };
    }
    const read = await this.#api.getDocument(this.#documentId);
    if (!read.ok) return writeErrorFor({ ok: false, error: read.error, rejected: false });
    const tab = findTab(read.value.tabs, this.#tabId);
    if (tab === undefined) {
      return { status: "error", error: sinkError("invalid-target", `Tab ${this.#tabId} not found in document ${this.#documentId}`) };
    }
    // Stale outranks equality (docs/CONTRACT.md §2.2): only short-circuit to
    // "unchanged" when the caller's revision still matches what's stored now.
    // Comparing both sides through the same renderer means the lossy Docs
    // round-trip (parseTabToSections drops markdown syntax) never causes a
    // false "changed" — whatever fidelity is lost is lost identically on both
    // operands. This compares content, not .spans: a revision that changes
    // only inline styling (e.g. adding **bold** around text that renders the
    // same) is indistinguishable here and reports unchanged. That's the same
    // lossy round-trip as Ruling 2 (parseTabToSections can't recover prior
    // styling to compare against), not a separate gap.
    if (read.value.revisionId === expectedRevision && contentKey(renderSections(sections)) === contentKey(renderSections(parseTabToSections(tab)))) {
      return { status: "unchanged", revision: read.value.revisionId };
    }
    // The notes changed, so the status line's "Updated" time moves with them. The
    // comparison above leaves the status lines out, so a pass that changes nothing
    // never rewrites the tab just to move the time.
    if (this.#status?.state === "running") this.#status = { state: "running", updatedAt: this.#now() };
    const result = await this.#writeTab(tab, sections, expectedRevision);
    if (!result.ok) return writeErrorFor(result);
    return { status: "written", revision: result.revisionId ?? expectedRevision };
  }

  /**
   * Rewrites the tab with the current status lines over the notes it already holds.
   * Best effort: the notes are what matter, so a failure here is reported and dropped.
   */
  async #rewriteStatus(): Promise<void> {
    const read = await this.#api.getDocument(this.#documentId);
    if (!read.ok) throw new Error(read.error.message);
    const tab = findTab(read.value.tabs, this.#tabId);
    if (tab === undefined) throw new Error(`Tab ${this.#tabId} not found in document ${this.#documentId}`);
    const result = await this.#writeTab(tab, this.#sectionsOf(tab), read.value.revisionId);
    if (!result.ok) throw new Error(result.error.message);
  }

  async #writeTab(tab: DocsTab, sections: readonly Section[], revision: string): Promise<TabWriteResult> {
    const write = ++this.#writes;
    const superseded = () => write !== this.#writes;
    const rendered = renderSections(sections, this.#preamble());
    const before = this.#unfinished;
    // Set before anything is sent. The insert can be in the tab long before its answer is
    // here, and a capture that is told to stop, or a pass that starts, does not wait for it.
    if (rendered.tables.length > 0) this.#unfinished = [sections, ...before];
    let tablesInserted = false;
    const result = await writeTab({
      api: this.#api,
      documentId: this.#documentId,
      tabId: this.#tabId,
      bodyEndIndex: tab.bodyEndIndex,
      rendered,
      revision,
      superseded,
      onTablesInserted: () => {
        tablesInserted = true;
        if (!superseded()) this.#unfinished = [sections];
      },
    });
    if (superseded()) return result;
    if (result.ok) this.#unfinished = [];
    // Docs turned the first batch down, so the tab still holds what it did. With no answer
    // it may have gone in all the same.
    else if (!tablesInserted && !isTransientDocsError(result.error)) this.#unfinished = before;
    return result;
  }

  /**
   * The notes the tab holds. When it shows a half-done write, blank tables where that write's
   * tables go, the answer is what was being written: shown blank tables as the current notes,
   * the agent would keep them blank and the next rewrite would make that permanent. Once any
   * cell has something in it the tab speaks for itself, including for what a person typed.
   */
  #sectionsOf(tab: DocsTab): readonly Section[] {
    const shown = parseTabToSections(tab);
    const tables = tablesOf(tab);
    if (tables.length === 0 || !tables.every(({ table }) => table.rows.every((row) => row.every(isBlankCell)))) return shown;
    const shape = JSON.stringify([
      shown.map(({ heading }) => heading.trim()),
      tables.map(({ table }) => table.rows.map((row) => row.length)),
    ]);
    return this.#unfinished.find((sections) => shape === JSON.stringify([
      sections.map(({ heading }) => heading.trim()),
      renderSections(sections).tables.map(({ rows }) => rows.map((row) => row.length)),
    ])) ?? shown;
  }

  #preamble(): readonly string[] {
    return captureStatusLines(this.#status, this.#startedAt, { locale: this.#locale, timeZone: this.#timeZone });
  }
}

/**
 * Everything a write puts in the tab except inline styling: the text, where the date chips
 * fall, and each table's cells. Two renders with the same key leave the same content.
 */
function contentKey(rendered: RenderedSections): string {
  const plain = (content: { text: string; dates: readonly { at: number; date: string }[] }) => [content.text, content.dates];
  return JSON.stringify([
    ...plain(rendered),
    rendered.tables.map((table) => [table.at, table.callout ?? null, table.rows.map((row) => row.map(plain))]),
  ]);
}

/**
 * Reconstructs the sections from what read() saw, as Markdown in the subset
 * `renderer.ts` writes: level-one and level-two headings start sections,
 * level-three headings stay inside them, lists keep their nesting, kind and
 * ticked state, paragraphs their bold, italic, strikethrough, highlight and link
 * runs and their date chips, and tables and callouts come back as Markdown tables
 * and `> [!type]` callouts. The agent revises these on its next pass, so anything
 * that came back flattened would be lost one pass later, and the status-line
 * rewrite at begin and finish would write the flattened version over the notes.
 */
function parseTabToSections(tab: DocsTab): readonly Section[] {
  const sections: Section[] = [];
  let current: { heading: string; blocks: DocsBlock[] } | undefined;
  const flush = (): void => {
    if (current !== undefined) sections.push({ heading: current.heading, markdown: blocksToMarkdown(current.blocks) });
  };
  for (const block of tab.paragraphs) {
    if (!("table" in block) && (block.headingLevel === 1 || block.headingLevel === 2)) {
      flush();
      current = { heading: block.text, blocks: [] };
      continue;
    }
    current?.blocks.push(block);
  }
  flush();
  return sections;
}

/**
 * Blocks are separated by a blank line and list items by a single newline, so
 * a paragraph after a list never reads as a continuation of its last item.
 */
function blocksToMarkdown(blocks: readonly DocsBlock[]): string {
  let markdown = "";
  let lastWasList = false;
  for (const block of blocks) {
    if ("table" in block) {
      markdown += (markdown.length === 0 ? "" : "\n\n") + tableToMarkdown(block.table);
      lastWasList = false;
      continue;
    }
    const content = block.markdown ?? block.text;
    const isList = block.bullet;
    const line = block.headingLevel === 3
      ? `### ${content}`
      : isList ? `${"    ".repeat(block.nestingLevel ?? 0)}${listMarker(block)}${content}` : content;
    const separator = markdown.length === 0 ? "" : isList && lastWasList ? "\n" : "\n\n";
    markdown += separator + line;
    lastWasList = isList;
  }
  return markdown;
}

/** A shaded one-cell table is a callout; any other table is a Markdown table, header row first. */
function tableToMarkdown(table: DocsTable["table"]): string {
  const only = table.rows.length === 1 && table.rows[0]!.length === 1 ? table.rows[0]![0]! : undefined;
  const callout = only?.fill === undefined ? undefined : calloutOfFill(only.fill);
  if (only !== undefined && callout !== undefined) {
    const body = blocksToMarkdown(only.paragraphs).split("\n").map((line) => (line.length === 0 ? ">" : `> ${line}`));
    return [`> [!${callout}]`, ...body].join("\n");
  }
  const columns = Math.max(1, ...table.rows.map((row) => row.length));
  const line = (cells: readonly string[]) => `| ${Array.from({ length: columns }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  const [header = [], ...rows] = table.rows;
  return [
    // The renderer bolds the header row itself, so it reads back without the markers.
    line(header.map((cell) => cellMarkdown(cell.paragraphs, true))),
    line(Array.from({ length: columns }, () => "---")),
    ...rows.map((row) => line(row.map((cell) => cellMarkdown(cell.paragraphs, false)))),
  ].join("\n");
}

function cellMarkdown(paragraphs: readonly DocsParagraph[], header: boolean): string {
  return paragraphs
    .map((paragraph) => {
      const markdown = paragraph.markdown ?? paragraph.text;
      return header && markdown === `**${paragraph.text}**` ? paragraph.text : markdown;
    })
    .join(" ")
    .replace(/\|/g, "\\|");
}

/** The callout whose fill is nearest, if any is close: Docs may round the colour it stores. */
function calloutOfFill(fill: RgbColor): CalloutType | undefined {
  let best: { type: CalloutType; distance: number } | undefined;
  for (const [type, color] of Object.entries(CALLOUT_FILLS) as [CalloutType, RgbColor][]) {
    const distance = Math.max(Math.abs(color.red - fill.red), Math.abs(color.green - fill.green), Math.abs(color.blue - fill.blue));
    if (distance <= 0.01 && (best === undefined || distance < best.distance)) best = { type, distance };
  }
  return best?.type;
}

function listMarker(paragraph: DocsParagraph): string {
  if (paragraph.listKind === "numbered") return "1. ";
  if (paragraph.listKind === "checkbox") return paragraph.checked === true ? "* [x] " : "* [ ] ";
  return "* ";
}

function readErrorFor(error: DocsApiError): SinkError {
  if (error.httpStatus === 404) return sinkError("not-found", error.message, error.cause);
  if (error.httpStatus === 401 || error.httpStatus === 403) return sinkError("forbidden", error.message, error.cause);
  // Anything transient is `busy` (docs/CONTRACT.md §4), including no network at all: core
  // turns notes off for good after three permanent read failures, and a Wi-Fi drop of about
  // a minute reaches that. `transport` is left for an answer core cannot use.
  if (isTransientDocsError(error)) return busySinkError(error.message, error.retryAfterMs, error.cause);
  return sinkError("transport", error.message, error.cause);
}

function writeErrorFor(failure: Extract<TabWriteResult, { ok: false }>): SinkWriteResult {
  const { error } = failure;
  // The real Google Docs API returns 400 (not 409/412) for a targetRevisionId
  // conflict (see Schema$WriteControl's doc comment in the googleapis types,
  // and this feature's spec's "Concurrency" section: "Treat the resulting 400
  // ... as an expected, retryable condition"). 400 also means a malformed
  // request, which `writeTab` tells apart by re-reading the revision: retried as
  // stale, the same bad requests would be re-queued on every pass, never reported.
  if (failure.rejected) {
    return { status: "error", error: sinkError("invalid-content", `Google Docs rejected the update: ${error.message}`, error.cause) };
  }
  if (error.httpStatus === 409 || error.httpStatus === 412 || error.httpStatus === 400) return { status: "stale" };
  // See the matching comment in readErrorFor. Here it also decides whether the closing pass
  // is tried again, so one 502 does not cost a meeting its last stretch of notes.
  if (isTransientDocsError(error)) {
    return { status: "busy", ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) };
  }
  if (error.httpStatus === 404) return { status: "error", error: sinkError("not-found", error.message, error.cause) };
  if (error.httpStatus === 401 || error.httpStatus === 403) return { status: "error", error: sinkError("forbidden", error.message, error.cause) };
  return { status: "error", error: sinkError("transport", error.message, error.cause) };
}
