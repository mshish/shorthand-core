// See src/google/docs-client.ts for why this is the per-API package, not "googleapis".
import type { docs_v1 } from "@googleapis/docs";
import { tableColumnWidths } from "./table-widths.js";
import { CALLOUT_FILLS, type DateMark, type ListPreset, type RenderedContent, type RenderedTable, type StyleSpan } from "./renderer.js";

export type BuildWriteRequestsOptions = Readonly<{
  tabId: string;
  bodyEndIndex: number;
  /** Where the rewrite begins; everything before it is left alone. The start of a paragraph; default 1, the whole tab. */
  startIndex?: number;
  text: string;
  spans: readonly StyleSpan[];
  dates?: readonly DateMark[];
  /** Inserted empty here; `buildTableFillRequests` fills them once their indexes are known. */
  tables?: readonly RenderedTable[];
}>;

const NAMED_STYLE_BY_LEVEL: Record<1 | 2 | 3, string> = {
  1: "HEADING_1",
  2: "HEADING_2",
  3: "HEADING_3",
};

/**
 * Every text style the renderer sets, cleared together (an empty textStyle resets a listed
 * field). A style missing here spreads: inserted text takes the style of the text it lands
 * next to, so one highlighted word would turn every later write yellow.
 */
const RESET_TEXT_FIELDS = "bold,italic,strikethrough,link,foregroundColor,fontSize,backgroundColor";

const MUTED_GREY = { red: 0.4, green: 0.4, blue: 0.4 };

/** Docs' own default highlighter yellow. Read-back treats any background colour as a highlight. */
export const HIGHLIGHT_YELLOW = { red: 1, green: 1, blue: 0 };

const BULLET_PRESET: Record<ListPreset, string> = {
  bullet: "BULLET_DISC_CIRCLE_SQUARE",
  numbered: "NUMBERED_DECIMAL_ALPHA_ROMAN",
  checkbox: "BULLET_CHECKBOX",
};

/**
 * The first of a write's two batches: delete, insert, style, then the requests that move
 * text, in that literal order. Style requests target offsets within the text insertText is
 * about to create, so they cannot run before it.
 *
 * `createParagraphBullets` deletes each paragraph's leading tabs, `insertDate` adds one
 * index, and `insertTable` adds a whole table, so each shifts every later index. Those run
 * last, from the end of the text backwards: each one only moves text after it, which no
 * remaining request touches, and the styles applied earlier move with the text they were
 * applied to. Each list block is its own request, because one request makes one Docs list.
 *
 * Tables go in empty. The Docs API does not allow writing to a table's cells in the batch
 * that inserts it (developers.google.com/docs/api/how-tos/tables), so a write with tables
 * needs a second batch, built by `buildTableFillRequests` from the indexes this one produced.
 */
export function buildWriteRequests(options: BuildWriteRequestsOptions): docs_v1.Schema$Request[] {
  const { tabId, bodyEndIndex, text, spans } = options;
  const startIndex = options.startIndex ?? 1;
  const requests: docs_v1.Schema$Request[] = [];

  if (bodyEndIndex - 1 > startIndex) {
    requests.push({
      deleteContentRange: { range: { tabId, startIndex, endIndex: bodyEndIndex - 1 } },
    });
  }
  if (text.length > 0) {
    requests.push({ insertText: { location: { tabId, index: startIndex }, text } });
    // Inserted paragraphs take the style of the paragraph they land in: the tab's last
    // paragraph, which survives every delete. Reset them first, so a last list item or a
    // muted line can never spread its bullet, heading or grey to the rest of the notes.
    const range = { tabId, startIndex, endIndex: startIndex + text.length };
    requests.push(
      { deleteParagraphBullets: { range } },
      { updateParagraphStyle: { range, paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, fields: "namedStyleType" } },
      { updateTextStyle: { range, textStyle: {}, fields: RESET_TEXT_FIELDS } },
    );
  }
  const content = { text, spans, dates: options.dates ?? [] };
  requests.push(...contentRequests(tabId, startIndex, content, options.tables ?? []));

  for (const request of requests) assertHasTabId(request);
  return requests;
}

/** Where `buildWriteRequests` left one table: its start, and each cell's first index. */
export type InsertedTable = Readonly<{ startIndex: number; cellStarts: readonly (readonly number[])[] }>;

/**
 * The second batch: each table's column widths, its cell contents, and a callout's fill. It
 * works from the last table back to the first, and within a table from the last cell back,
 * so every insertion only moves content no remaining request addresses. A table's widths
 * and fill go before its own cells are written, while its start index is still the one read.
 *
 * `textWidthPt` is the width the tables are fitted to; see `tableColumnWidths`.
 */
export function buildTableFillRequests(
  tabId: string,
  inserted: readonly InsertedTable[],
  tables: readonly RenderedTable[],
  textWidthPt: number,
): docs_v1.Schema$Request[] {
  if (inserted.length !== tables.length) {
    throw new Error(`Expected ${tables.length} tables in the tab, found ${inserted.length}`);
  }
  const requests: docs_v1.Schema$Request[] = [];
  for (let index = tables.length - 1; index >= 0; index -= 1) {
    const table = tables[index]!;
    const target = inserted[index]!;
    const widths = tableColumnWidths(table, textWidthPt);
    widths?.forEach((width, column) => {
      requests.push({
        updateTableColumnProperties: {
          tableStartLocation: { tabId, index: target.startIndex },
          columnIndices: [column],
          tableColumnProperties: { widthType: "FIXED_WIDTH", width: { magnitude: width, unit: "PT" } },
          fields: "widthType,width",
        },
      });
    });
    if (table.callout !== undefined) {
      const color = { color: { rgbColor: CALLOUT_FILLS[table.callout] } };
      // A border in the fill's own colour: the box reads as one shaded block, not a grid.
      const border = { color, width: { magnitude: 1, unit: "PT" }, dashStyle: "SOLID" };
      requests.push({
        updateTableCellStyle: {
          tableStartLocation: { tabId, index: target.startIndex },
          tableCellStyle: { backgroundColor: color, borderTop: border, borderBottom: border, borderLeft: border, borderRight: border },
          fields: "backgroundColor,borderTop,borderBottom,borderLeft,borderRight",
        },
      });
    }
    for (let row = table.rows.length - 1; row >= 0; row -= 1) {
      const cells = table.rows[row]!;
      for (let column = cells.length - 1; column >= 0; column -= 1) {
        const start = target.cellStarts[row]?.[column];
        if (start === undefined) throw new Error(`Table ${index} has no cell at row ${row}, column ${column}`);
        const content = cells[column]!;
        // A cell already ends in its own paragraph mark, so the content's last newline is that one.
        const text = content.text.endsWith("\n") ? content.text.slice(0, -1) : content.text;
        if (text.length > 0) {
          requests.push({ insertText: { location: { tabId, index: start }, text } });
          const range = { tabId, startIndex: start, endIndex: start + text.length };
          requests.push({ updateTextStyle: { range, textStyle: {}, fields: RESET_TEXT_FIELDS } });
        }
        requests.push(...contentRequests(tabId, start, content, []));
      }
    }
  }
  for (const request of requests) assertHasTabId(request);
  return requests;
}

type ListSpan = StyleSpan & { style: { kind: "list"; preset: ListPreset } };

type Mover =
  | { at: number; order: 0; list: ListSpan }
  | { at: number; order: 1; date: DateMark }
  | { at: number; order: 2; table: RenderedTable };

/** Styles for content already inserted at `base`, then its index-moving requests from the end backwards. */
function contentRequests(
  tabId: string,
  base: number,
  content: RenderedContent,
  tables: readonly RenderedTable[],
): docs_v1.Schema$Request[] {
  const requests: docs_v1.Schema$Request[] = [];
  // A zero-length span would become a degenerate startIndex === endIndex
  // request, which the real Docs API rejects with a 400 that fails the entire
  // atomic batchUpdate. renderer.ts does not produce these; this is a backstop.
  const nonEmpty = content.spans.filter((span) => span.end > span.start);
  for (const span of nonEmpty) {
    if (span.style.kind !== "list") requests.push(styleRequest(tabId, base, span));
  }
  const movers: Mover[] = [
    ...nonEmpty
      .filter((span): span is ListSpan => span.style.kind === "list")
      .map((list): Mover => ({ at: list.start, order: 0, list })),
    ...content.dates.map((date): Mover => ({ at: date.at, order: 1, date })),
    ...tables.map((table): Mover => ({ at: table.at, order: 2, table })),
  ];
  // Latest first; at one offset a date goes in before the list that starts there, so the
  // list's range can count it.
  movers.sort((left, right) => right.at - left.at || right.order - left.order);
  for (const mover of movers) {
    if (mover.order === 0) {
      const { start, end, style } = mover.list;
      // Every date inside this list went in already, one index each.
      const dates = content.dates.filter((date) => date.at >= start && date.at < end).length;
      requests.push({
        createParagraphBullets: {
          range: { tabId, startIndex: base + start, endIndex: base + end + dates },
          bulletPreset: BULLET_PRESET[style.preset],
        },
      });
    } else if (mover.order === 1) {
      // Midnight UTC, with no time zone: Docs refuses a zone on a chip that shows no time
      // ("Time zone ID must be unset if time format is not TIME_FORMAT_HOUR_MINUTE_TIMEZONE"),
      // and with none it shows the timestamp in UTC, which is then exactly this day.
      requests.push({
        insertDate: {
          location: { tabId, index: base + mover.date.at },
          dateElementProperties: { timestamp: `${mover.date.date}T00:00:00Z` },
        },
      });
    } else {
      // The placeholder paragraph at `at` is split by the newline insertTable adds before
      // the table, so the table sits between two empty paragraphs and never inherits a
      // heading or bullet from its neighbours.
      requests.push({
        insertTable: {
          location: { tabId, index: base + mover.table.at },
          rows: mover.table.rows.length,
          columns: Math.max(1, ...mover.table.rows.map((row) => row.length)),
        },
      });
    }
  }
  return requests;
}

function styleRequest(tabId: string, base: number, span: StyleSpan): docs_v1.Schema$Request {
  const range = { tabId, startIndex: span.start + base, endIndex: span.end + base };
  switch (span.style.kind) {
    case "heading":
      return {
        updateParagraphStyle: {
          range,
          paragraphStyle: { namedStyleType: NAMED_STYLE_BY_LEVEL[span.style.level] },
          fields: "namedStyleType",
        },
      };
    case "bold":
      return { updateTextStyle: { range, textStyle: { bold: true }, fields: "bold" } };
    case "italic":
      return { updateTextStyle: { range, textStyle: { italic: true }, fields: "italic" } };
    case "strikethrough":
      return { updateTextStyle: { range, textStyle: { strikethrough: true }, fields: "strikethrough" } };
    case "highlight":
      return { updateTextStyle: { range, textStyle: { backgroundColor: { color: { rgbColor: HIGHLIGHT_YELLOW } } }, fields: "backgroundColor" } };
    case "link":
      return { updateTextStyle: { range, textStyle: { link: { url: span.style.url } }, fields: "link" } };
    case "muted":
      return {
        updateTextStyle: {
          range,
          textStyle: { foregroundColor: { color: { rgbColor: MUTED_GREY } }, fontSize: { magnitude: 9, unit: "PT" } },
          fields: "foregroundColor,fontSize",
        },
      };
    case "list":
      throw new Error("List spans are built by contentRequests, not styleRequest");
  }
}

function assertHasTabId(request: docs_v1.Schema$Request): void {
  const range = request.deleteContentRange?.range
    ?? request.deleteParagraphBullets?.range
    ?? request.updateParagraphStyle?.range
    ?? request.createParagraphBullets?.range
    ?? request.updateTextStyle?.range;
  const location = request.insertText?.location
    ?? request.insertDate?.location
    ?? request.insertTable?.location
    ?? request.updateTableCellStyle?.tableStartLocation
    ?? request.updateTableColumnProperties?.tableStartLocation;
  const tabId = range?.tabId ?? location?.tabId;
  if (tabId === undefined || tabId === null || tabId.length === 0) {
    throw new Error(`Docs request built without a tabId: ${JSON.stringify(request)}`);
  }
}
