import { isTransientDocsError, type DocsApiError, type DocsTab, type DocsTable, type DocsTableCell, type GoogleDocsApi } from "./docs-client.js";
import type { RenderedSections } from "./renderer.js";
import { buildTableFillRequests, buildWriteRequests } from "./requests.js";
import { DEFAULT_TEXT_WIDTH_PT } from "./table-widths.js";
import type { docs_v1 } from "@googleapis/docs";

export type TabWriteOptions = Readonly<{
  api: GoogleDocsApi;
  documentId: string;
  tabId: string;
  /** From the read the rewrite is based on: everything before it in the tab is replaced. */
  bodyEndIndex: number;
  rendered: RenderedSections;
  /** The revision the first batch must apply to. Absent for a tab Shorthand alone writes. */
  revision?: string;
  /** Called once the text and the empty tables are in the tab, before any cell is filled. */
  onTablesInserted?: () => void;
  /**
   * Whether a later rewrite of the same tab has begun. A pass that ran out of time leaves its
   * write running, and that write must not go on to fill tables the next pass put there.
   */
  superseded?: () => boolean;
}>;

export type TabWriteResult =
  | Readonly<{ ok: true; revisionId: string | undefined }>
  /**
   * `rejected` means Docs refused the requests themselves, not the revision: a 400 while the
   * document is still at the revision the batch named. Retrying such a write as stale would
   * send the same bad requests forever.
   */
  | Readonly<{
    ok: false;
    error: DocsApiError;
    rejected: boolean;
  }>;

/** Waits before trying a failed table fill again, while the pass it belongs to is still open. */
const FILL_RETRY_DELAYS_MS = [500, 2_000] as const;
/** A longer wait than this is the next pass's job; this one must not spend its whole budget here. */
const MAX_FILL_RETRY_WAIT_MS = 10_000;

/**
 * Rewrites a whole tab. Notes without tables go in one atomic batch. Notes with tables take
 * two, because the Docs API does not allow writing a table's cells in the batch that inserts
 * it (developers.google.com/docs/api/how-tos/tables): the first inserts the text and empty
 * tables, a read finds where their cells landed, and the second fills them on the revision
 * the first returned, so an edit in between fails it rather than being written over. The
 * second batch also sizes each table's columns to its content, from the page width that
 * same read reports; widths are not part of the notes, so read-back never sees them.
 *
 * The pair is not atomic. A second batch that fails for a transient reason is tried again
 * here, because until it lands the tab shows empty tables. If it still fails, the caller must
 * not take the tab's blank tables for the notes; `onTablesInserted` says when that risk begins.
 */
export async function writeTab(options: TabWriteOptions): Promise<TabWriteResult> {
  const { api, documentId, tabId, rendered } = options;
  const first = buildWriteRequests({ tabId, bodyEndIndex: options.bodyEndIndex, ...rendered });
  if (first.length === 0) return { ok: true, revisionId: options.revision };
  const written = await send(api, documentId, first, options.revision, options.revision);
  if (!written.ok || rendered.tables.length === 0) return written;
  options.onTablesInserted?.();

  for (let retry = 0; ; retry += 1) {
    const filled = await fillTables(options, written.revisionId);
    if (filled.ok) return filled;
    const delayMs = Math.max(FILL_RETRY_DELAYS_MS[retry] ?? Infinity, filled.error.retryAfterMs ?? 0);
    if (delayMs > MAX_FILL_RETRY_WAIT_MS || !isTransientDocsError(filled.error)) return filled;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** The second batch: finds the empty tables the first one inserted and fills their cells. */
async function fillTables(options: TabWriteOptions, revision: string | undefined): Promise<TabWriteResult> {
  const { api, documentId, tabId, rendered } = options;
  const superseded: TabWriteResult = {
    ok: false, error: { httpStatus: 409, message: `Tab ${tabId} is being rewritten with newer notes` }, rejected: false,
  };
  if (options.superseded?.()) return superseded;
  const read = await api.getDocument(documentId);
  // Again after the read: the tables it found may be the newer rewrite's.
  if (options.superseded?.()) return superseded;
  if (!read.ok) return { ok: false, error: read.error, rejected: false };
  const tab = findTab(read.value.tabs, tabId);
  if (tab === undefined) {
    return { ok: false, error: { httpStatus: 404, message: `Tab ${tabId} not found in document ${documentId}` }, rejected: false };
  }
  const tables = tablesOf(tab);
  // An earlier try went in and only its answer was lost. Filling again would double every cell.
  if (alreadyFilled(tables, rendered)) return { ok: true, revisionId: read.value.revisionId };
  const inserted = tables
    .map(({ table }) => ({ startIndex: table.startIndex, cellStarts: table.rows.map((row) => row.map((cell) => cell.contentStartIndex)) }));
  if (inserted.length !== rendered.tables.length) {
    // Someone changed the tab between the batches. A conflict, so the pass is retried on a fresh read.
    return {
      ok: false,
      error: { httpStatus: 409, message: `Expected ${rendered.tables.length} tables in tab ${tabId}, found ${inserted.length}` },
      rejected: false,
    };
  }
  const fill = buildTableFillRequests(tabId, inserted, rendered.tables, tab.textWidthPt ?? DEFAULT_TEXT_WIDTH_PT);
  // A 400 here is judged against the read just made, which is what the document is at now.
  return send(api, documentId, fill, revision, read.value.revisionId);
}

async function send(
  api: GoogleDocsApi,
  documentId: string,
  requests: readonly docs_v1.Schema$Request[],
  revision: string | undefined,
  /** The revision the document was last seen at, to tell a bad request from a moved document. */
  seenRevision: string | undefined,
): Promise<TabWriteResult> {
  const result = await api.batchUpdate(documentId, requests, revision);
  if (result.ok) return { ok: true, revisionId: result.value.revisionId };
  if (result.error.httpStatus !== 400) return { ok: false, error: result.error, rejected: false };
  // Docs answers 400 both for a revision it will not apply to and for a malformed request.
  // Without a revision to conflict, or with the document still where it was, it is the requests.
  if (seenRevision === undefined) return { ok: false, error: result.error, rejected: true };
  const current = await api.getDocument(documentId);
  return { ok: false, error: result.error, rejected: current.ok && current.value.revisionId === seenRevision };
}

/** Whether every cell the notes put something in has something in it. */
function alreadyFilled(tables: readonly DocsTable[], rendered: RenderedSections): boolean {
  if (tables.length !== rendered.tables.length) return false;
  let filled = false;
  for (const [index, { rows }] of rendered.tables.entries()) {
    for (const [rowIndex, row] of rows.entries()) {
      for (const [cellIndex, content] of row.entries()) {
        if (content.text.trim().length === 0 && content.dates.length === 0) continue;
        const cell = tables[index]!.table.rows[rowIndex]?.[cellIndex];
        if (cell === undefined || isBlankCell(cell)) return false;
        filled = true;
      }
    }
  }
  return filled;
}

export function tablesOf(tab: DocsTab): readonly DocsTable[] {
  return tab.paragraphs.filter((block): block is DocsTable => "table" in block);
}

export function isBlankCell(cell: DocsTableCell): boolean {
  return cell.paragraphs.every((paragraph) => (paragraph.markdown ?? paragraph.text).trim().length === 0);
}

export function findTab(tabs: readonly DocsTab[], tabId: string): DocsTab | undefined {
  for (const tab of tabs) {
    if (tab.tabId === tabId) return tab;
    const found = findTab(tab.childTabs, tabId);
    if (found !== undefined) return found;
  }
  return undefined;
}
