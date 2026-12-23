// Imported from the per-API `@googleapis/docs` package, not the `googleapis` metapackage:
// `googleapis`'s root entry eagerly requires all ~330 generated API clients (Drive, Sheets,
// Compute, ...) to build the `google.<api>()` shortcut object, so loading it just to reach
// Docs costs several real seconds even on a fast machine — see the googleapis README's own
// "reduce startup times" section, which names this exact package as the fix. That load
// happens on the failure path too (a missing/invalid credentials file is still `--sink
// google`), so it was eating most of the 10s budget the CLI integration tests give a
// spawned process before the sink resolves anything, leaving near-zero margin for normal
// machine load.
import { docs, type docs_v1 } from "@googleapis/docs";
import { OAuth2Client } from "google-auth-library";
import type { TokenProvider } from "../auth/token-provider.js";

/** `httpStatus` is 0 when there was no usable answer; `malformed` tells an answer core cannot read from none at all. */
export type DocsApiError = Readonly<{ httpStatus: number; retryAfterMs?: number; message: string; cause?: unknown; malformed?: true }>;
export type DocsApiResult<T> = { ok: true; value: T } | { ok: false; error: DocsApiError };

export type DocsListKind = "numbered" | "checkbox";
export type DocsParagraph = Readonly<{
  text: string;
  headingLevel?: 1 | 2 | 3;
  bullet: boolean;
  /** List nesting depth; absent for depth zero and for paragraphs outside a list. */
  nestingLevel?: number;
  /** Absent for a plain bulleted list. */
  listKind?: DocsListKind;
  /** A checklist item that is struck through, which is how Docs shows a ticked box. */
  checked?: true;
  /**
   * The paragraph as inline Markdown (bold, italic, strikethrough, `==highlight==`, links,
   * and `@date(YYYY-MM-DD)` for a date chip), present only when it differs from `text`.
   */
  markdown?: string;
}>;
/** One table cell: where its content starts, its paragraphs, and its fill if it has one. */
export type DocsTableCell = Readonly<{
  contentStartIndex: number;
  paragraphs: readonly DocsParagraph[];
  /** The cell's background colour, which is how a callout box is told from a plain table. */
  fill?: Readonly<{ red: number; green: number; blue: number }>;
}>;
export type DocsTable = Readonly<{
  table: Readonly<{ startIndex: number; rows: readonly (readonly DocsTableCell[])[] }>;
}>;
/** A top-level block of a tab: a paragraph, or a table. */
export type DocsBlock = DocsParagraph | DocsTable;
export type DocsTab = Readonly<{
  tabId: string;
  /** The tab's name as shown in the doc. Optional so test fakes need not set it. */
  title?: string;
  bodyEndIndex: number;
  /**
   * The width text can use, in points: the page less its left and right margins. Absent
   * for a pageless tab, or when the read carried no page size.
   */
  textWidthPt?: number;
  /** The tab's top-level blocks in order. Tables are here too, so a reader narrows with `"table" in block`. */
  paragraphs: readonly DocsBlock[];
  childTabs: readonly DocsTab[];
}>;
export type GetDocumentValue = Readonly<{ revisionId: string; tabs: readonly DocsTab[] }>;
export type BatchUpdateValue = Readonly<{ revisionId: string }>;

export interface GoogleDocsApi {
  getDocument(documentId: string): Promise<DocsApiResult<GetDocumentValue>>;
  batchUpdate(
    documentId: string,
    requests: readonly docs_v1.Schema$Request[],
    targetRevisionId?: string,
  ): Promise<DocsApiResult<BatchUpdateValue>>;
  /** `parentTabId` nests the new tab under that one; without it the tab is top-level. */
  addDocumentTab(
    documentId: string,
    title: string,
    options?: Readonly<{ parentTabId?: string }>,
  ): Promise<DocsApiResult<{ tabId: string }>>;
}

type DocsResource = Pick<docs_v1.Docs, "documents">;

/**
 * How long one request may go unanswered. Neither gaxios nor node-fetch has a default, and a
 * laptop that slept or changed networks leaves sockets that never answer and never fail.
 */
export const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;
/**
 * The same for reading a document. The limit covers the whole download, not only the wait for
 * it to start, and a doc with a few long meetings in it can take a slow connection a while.
 */
export const GOOGLE_READ_TIMEOUT_MS = 60_000;

export class GoogleApiDocsClient implements GoogleDocsApi {
  readonly #documents: DocsResource["documents"];
  readonly #request: Readonly<{ timeout: number }>;
  readonly #read: Readonly<{ timeout: number; retryConfig: Readonly<{ noResponseRetries: number }> }>;

  constructor(tokenProvider: TokenProvider, docsResource?: DocsResource, options: Readonly<{ requestTimeoutMs?: number }> = {}) {
    this.#request = { timeout: options.requestTimeoutMs ?? GOOGLE_REQUEST_TIMEOUT_MS };
    // gaxios tries a GET that got no answer twice more by default, three minutes in all here.
    this.#read = { timeout: options.requestTimeoutMs ?? GOOGLE_READ_TIMEOUT_MS, retryConfig: { noResponseRetries: 1 } };
    if (docsResource !== undefined) {
      this.#documents = docsResource.documents;
      return;
    }
    const auth = new OAuth2Client();
    auth.setCredentials({});
    // refreshHandler is google-auth-library's own public, documented seam for
    // exactly this "bring your own token supplier" case (see its README's
    // refreshHandler example). OAuth2Client.requestAsync() -> getRequestMetadataAsync()
    // calls refreshHandler() whenever there's no cached, non-expiring access_token,
    // then setCredentials()s the result — so returning an already-expired
    // expiry_date below makes isTokenExpiring() true on every subsequent call,
    // which means every request re-invokes refreshHandler and asks the
    // TokenProvider fresh, rather than caching a token this client has no way to
    // invalidate on `revoked` (that invalidation is the TokenProvider's job).
    // An earlier version of this reached the same behavior by overriding
    // getRequestMetadataAsync directly, which required a cast because that method
    // is `protected` — internal to OAuth2Client, not part of its public contract,
    // so depending on its exact name/behavior could silently break on a future
    // patch/minor bump. refreshHandler is the field the library documents for this
    // purpose, so it needs no cast and is safe to rely on across versions.
    auth.refreshHandler = async () => {
      const result = await tokenProvider.getAccessToken();
      if (!result.ok) {
        // A synthetic httpStatus so toDocsApiError's catch handler preserves the
        // TokenProvider's own not-authorized/revoked/transport distinction instead
        // of collapsing everything to httpStatus 0 -> transport. not-authorized and
        // revoked both map to 401 (readErrorFor/writeErrorFor turn that into
        // "forbidden", the correct "go re-authenticate" signal); transport stays at
        // 0, which they turn into "busy", like any request that got no answer.
        const httpStatus = result.error.code === "transport" ? 0 : 401;
        // OAuth2Client.requestAsync's own catch handler unconditionally reads
        // `res.config.data` off whatever `.response` is present (to check
        // whether the request body was a readable stream, for its retry
        // logic) — a `.response` without a `.config` object makes THAT access
        // throw, discarding this error in favor of an unrelated TypeError.
        // An empty `config` avoids that without adding retry-relevant fields.
        throw Object.assign(
          new Error(`TokenProvider: ${result.error.code}: ${result.error.message}`),
          { response: { status: httpStatus, config: {} }, cause: result.error },
        );
      }
      // expiry_date 0 is always in the past, so isTokenExpiring() is always true
      // and OAuth2Client never serves a cached access_token — see the comment
      // above auth.refreshHandler.
      return { access_token: result.token, expiry_date: 0 };
    };
    this.#documents = docs({ version: "v1", auth }).documents;
  }

  async getDocument(documentId: string): Promise<DocsApiResult<GetDocumentValue>> {
    try {
      const response = await this.#documents.get({ documentId, includeTabsContent: true }, this.#read);
      const revisionId = response.data.revisionId;
      // docs/CONTRACT.md §2.3 requires revision to be a non-empty string. Silently
      // defaulting to "" here would hand that empty string straight back as the
      // next expectedRevision instead of surfacing the missing-field response as
      // an error.
      if (revisionId === undefined || revisionId === null || revisionId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no revisionId", cause: response.data, malformed: true },
        };
      }
      const tabs = (response.data.tabs ?? []).map(toDocsTab);
      return { ok: true, value: { revisionId, tabs } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }

  async batchUpdate(
    documentId: string,
    requests: readonly docs_v1.Schema$Request[],
    targetRevisionId?: string,
  ): Promise<DocsApiResult<BatchUpdateValue>> {
    try {
      const response = await this.#documents.batchUpdate({
        documentId,
        requestBody: {
          requests: [...requests],
          ...(targetRevisionId === undefined ? {} : { writeControl: { targetRevisionId } }),
        },
      }, this.#request);
      const revisionId = response.data.writeControl?.requiredRevisionId;
      if (revisionId === undefined || revisionId === null || revisionId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no revisionId", cause: response.data, malformed: true },
        };
      }
      return { ok: true, value: { revisionId } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }

  async addDocumentTab(
    documentId: string,
    title: string,
    options: Readonly<{ parentTabId?: string }> = {},
  ): Promise<DocsApiResult<{ tabId: string }>> {
    const tabProperties = options.parentTabId === undefined ? { title } : { title, parentTabId: options.parentTabId };
    try {
      const response = await this.#documents.batchUpdate({
        documentId,
        requestBody: { requests: [{ addDocumentTab: { tabProperties } }] },
      }, this.#request);
      const tabId = response.data.replies?.[0]?.addDocumentTab?.tabProperties?.tabId;
      if (tabId === undefined || tabId === null || tabId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no tabId for the new tab", cause: response.data, malformed: true },
        };
      }
      return { ok: true, value: { tabId } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }
}

const HEADING_LEVEL_BY_NAMED_STYLE: Record<string, 1 | 2 | 3> = {
  HEADING_1: 1,
  HEADING_2: 2,
  HEADING_3: 3,
};

function toDocsTab(tab: docs_v1.Schema$Tab): DocsTab {
  const content = tab.documentTab?.body?.content ?? [];
  const lists = tab.documentTab?.lists ?? {};
  const bodyEndIndex = content.reduce((max, element) => Math.max(max, element.endIndex ?? 0), 0);
  const paragraphs = toDocsBlocks(content, lists);
  const title = tab.tabProperties?.title;
  const textWidthPt = textWidthOf(tab.documentTab?.documentStyle);
  return {
    tabId: tab.tabProperties?.tabId ?? "",
    ...(typeof title === "string" ? { title } : {}),
    bodyEndIndex,
    ...(textWidthPt === undefined ? {} : { textWidthPt }),
    paragraphs,
    childTabs: (tab.childTabs ?? []).map(toDocsTab),
  };
}

/** Docs' default page margin, one inch, for a side the read leaves out. */
const DEFAULT_MARGIN_PT = 72;

/**
 * Page width less the side margins. A pageless tab has none: Docs does not render its page
 * size or margins (developers.google.com/docs/api/reference/rest/v1/documents#DocumentStyle).
 * shortcut: a section's own margins (SectionStyle) are not read, so a doc whose sections
 * override the document's margins gets the document's; read them if that shows up.
 */
function textWidthOf(style: docs_v1.Schema$DocumentStyle | undefined): number | undefined {
  if (style?.documentFormat?.documentMode === "PAGELESS") return undefined;
  const page = style?.pageSize?.width?.magnitude;
  if (page === undefined || page === null) return undefined;
  const width = page - (style?.marginLeft?.magnitude ?? DEFAULT_MARGIN_PT) - (style?.marginRight?.magnitude ?? DEFAULT_MARGIN_PT);
  return width > 0 ? width : undefined;
}

/**
 * Paragraphs and tables in document order. Empty paragraphs are dropped: the renderer never
 * writes one except the pair around each table, which carry nothing to read back.
 */
function toDocsBlocks(
  content: readonly docs_v1.Schema$StructuralElement[],
  lists: Readonly<Record<string, docs_v1.Schema$List>>,
): DocsBlock[] {
  const blocks: DocsBlock[] = [];
  for (const element of content) {
    if (element.paragraph !== undefined && element.paragraph !== null) {
      const paragraph = toDocsParagraph(element.paragraph, lists);
      if (paragraph.text.length > 0) blocks.push(paragraph);
    } else if (element.table !== undefined && element.table !== null) {
      const rows = (element.table.tableRows ?? []).map((row) => (row.tableCells ?? []).map((cell) => toDocsTableCell(cell, lists)));
      blocks.push({ table: { startIndex: element.startIndex ?? 0, rows } });
    }
  }
  return blocks;
}

function toDocsTableCell(cell: docs_v1.Schema$TableCell, lists: Readonly<Record<string, docs_v1.Schema$List>>): DocsTableCell {
  const content = cell.content ?? [];
  const rgb = cell.tableCellStyle?.backgroundColor?.color?.rgbColor;
  return {
    contentStartIndex: content[0]?.startIndex ?? cell.startIndex ?? 0,
    // Only paragraphs: the renderer never nests a table in a cell.
    paragraphs: toDocsBlocks(content, lists).filter((block): block is DocsParagraph => !("table" in block)),
    ...(rgb === undefined || rgb === null ? {} : { fill: { red: rgb.red ?? 0, green: rgb.green ?? 0, blue: rgb.blue ?? 0 } }),
  };
}

const NUMBERED_GLYPH_TYPES = new Set(["DECIMAL", "ZERO_DECIMAL", "UPPER_ALPHA", "ALPHA", "UPPER_ROMAN", "ROMAN"]);

type TextRun = Readonly<{
  content: string;
  bold: boolean;
  italic: boolean;
  strikethrough: boolean;
  highlight: boolean;
  url?: string;
  /** Set for a date chip: its day as YYYY-MM-DD, with `content` the text Docs shows. */
  date?: string;
}>;

function toDocsParagraph(
  paragraph: docs_v1.Schema$Paragraph,
  lists: Readonly<Record<string, docs_v1.Schema$List>>,
): DocsParagraph {
  const runs = mergeRuns((paragraph.elements ?? []).flatMap((element): TextRun[] => {
    if (element.dateElement !== undefined && element.dateElement !== null) {
      const properties = element.dateElement.dateElementProperties;
      const date = dateOf(properties);
      if (date === undefined) return [];
      return [{ ...styleOf(element.dateElement.textStyle), content: properties?.displayText ?? date, date }];
    }
    const run = element.textRun;
    if (run === undefined || run === null) return [];
    return [{ ...styleOf(run.textStyle), content: run.content ?? "" }];
  }));
  const text = runs.map((run) => run.content).join("").replace(/\n$/, "");
  const namedStyle = paragraph.paragraphStyle?.namedStyleType;
  const headingLevel =
    namedStyle !== undefined && namedStyle !== null ? HEADING_LEVEL_BY_NAMED_STYLE[namedStyle] : undefined;
  const bullet = paragraph.bullet ?? undefined;
  const nestingLevel = bullet?.nestingLevel ?? 0;
  const listKind = bullet === undefined ? undefined : listKindOf(lists[bullet.listId ?? ""], nestingLevel);
  // A date chip is left out: it goes in after the strikethrough, so it need not carry it.
  const visible = runs.filter((run) => run.date === undefined && run.content.replace(/\n$/, "").trim().length > 0);
  const checked = listKind === "checkbox" && visible.length > 0 && visible.every((run) => run.strikethrough);
  const markdown = runsToMarkdown(checked ? runs.map((run) => ({ ...run, strikethrough: false })) : runs)
    .replace(/\n$/, "");
  return {
    text,
    ...(headingLevel === undefined ? {} : { headingLevel }),
    bullet: bullet !== undefined,
    ...(bullet !== undefined && nestingLevel > 0 ? { nestingLevel } : {}),
    ...(listKind === undefined ? {} : { listKind }),
    ...(checked ? { checked: true as const } : {}),
    ...(markdown === text ? {} : { markdown }),
  };
}

function styleOf(textStyle: docs_v1.Schema$TextStyle | undefined | null): Omit<TextRun, "content"> {
  const style = textStyle ?? {};
  const url = style.link?.url ?? undefined;
  const background = style.backgroundColor?.color?.rgbColor;
  return {
    bold: style.bold === true,
    italic: style.italic === true,
    strikethrough: style.strikethrough === true,
    // Any background colour, so a highlight a person added in another colour survives as one.
    highlight: background !== undefined && background !== null,
    ...(url === undefined || url === null ? {} : { url }),
  };
}

/** A date chip's day, in the chip's own time zone (UTC when it has none), which is the day Docs shows. */
function dateOf(properties: docs_v1.Schema$DateElementProperties | undefined | null): string | undefined {
  const timestamp = properties?.timestamp;
  if (timestamp === undefined || timestamp === null) return undefined;
  const instant = new Date(timestamp);
  if (Number.isNaN(instant.getTime())) return undefined;
  const format = (timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  try {
    return format(properties?.timeZoneId ?? "UTC");
  } catch {
    // Docs' own default is spelled `etc/UTC`, which Intl may not accept.
    return format("UTC");
  }
}

/**
 * A list's kind, read from its glyph at that nesting level. A numbered list has a
 * numbering glyph type and a bulleted one a glyph symbol; a checklist has neither.
 */
function listKindOf(list: docs_v1.Schema$List | undefined, nestingLevel: number): DocsListKind | undefined {
  const levels = list?.listProperties?.nestingLevels;
  if (levels === undefined || levels === null || levels.length === 0) return undefined;
  const level = levels[Math.min(nestingLevel, levels.length - 1)]!;
  if (level.glyphType !== undefined && level.glyphType !== null && NUMBERED_GLYPH_TYPES.has(level.glyphType)) {
    return "numbered";
  }
  if (typeof level.glyphSymbol === "string" && level.glyphSymbol.length > 0) return undefined;
  return "checkbox";
}

function sameStyle(left: TextRun, right: TextRun): boolean {
  return left.date === undefined && right.date === undefined
    && left.bold === right.bold
    && left.italic === right.italic
    && left.strikethrough === right.strikethrough
    && left.highlight === right.highlight
    && left.url === right.url;
}

/** Docs can split one styled stretch across runs; join them so the Markdown stays clean. */
function mergeRuns(runs: readonly TextRun[]): TextRun[] {
  const merged: TextRun[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (last !== undefined && sameStyle(last, run)) merged[merged.length - 1] = { ...last, content: last.content + run.content };
    else merged.push(run);
  }
  return merged;
}

function runsToMarkdown(runs: readonly TextRun[]): string {
  return mergeRuns(runs).map((run) => {
    // Markdown markers must hug the text, so surrounding whitespace stays outside them.
    const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(run.content)!;
    const [, lead, core, trail] = match as unknown as [string, string, string, string];
    if (run.date !== undefined) return `@date(${run.date})`;
    if (core.length === 0) return run.content;
    let wrapped = core;
    if (run.url !== undefined) wrapped = `[${wrapped}](${run.url})`;
    if (run.highlight) wrapped = `==${wrapped}==`;
    if (run.strikethrough) wrapped = `~~${wrapped}~~`;
    if (run.italic) wrapped = `*${wrapped}*`;
    if (run.bold) wrapped = `**${wrapped}**`;
    return `${lead}${wrapped}${trail}`;
  }).join("");
}

function toDocsApiError(error: unknown): DocsApiError {
  const response = (error as { response?: { status?: number; headers?: unknown } }).response;
  const status = response?.status ?? 0;
  // gaxios's GaxiosResponse extends the real fetch Response type, so `.headers`
  // is a Headers instance in production — `headers["retry-after"]` on a Headers
  // instance is always undefined; it must be read via `.get()`. A plain object
  // (as used by this repo's own fakes) is also accepted so both shapes work.
  const headers = response?.headers as { get?: (name: string) => string | null } | Record<string, string> | undefined;
  const retryAfterHeader = typeof headers?.get === "function"
    ? headers.get("retry-after")
    : (headers as Record<string, string> | undefined)?.["retry-after"];
  const retryAfterSeconds = retryAfterHeader === null || retryAfterHeader === undefined
    ? undefined
    : Number(retryAfterHeader);
  // An HTTP-date-format Retry-After value (or any other non-numeric value)
  // must not silently become NaN; docs/CONTRACT.md §4 requires the value be
  // positive when present at all.
  const retryAfterMs = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
    ? retryAfterSeconds * 1000
    : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return { httpStatus: status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), message, cause: error };
}

/**
 * A failure that says nothing about the document or the request: no answer at all, or one of
 * Google's own 408, 429 or 5xx. The same call can succeed a moment later.
 */
export function isTransientDocsError(error: DocsApiError): boolean {
  if (error.httpStatus === 0) return error.malformed !== true;
  return error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500;
}
