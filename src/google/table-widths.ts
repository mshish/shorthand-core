import type { RenderedContent, RenderedTable } from "./renderer.js";

/**
 * Column widths for a Docs table, in points, sized to what each column holds.
 *
 * The Docs API has no auto-fit: a column is EVENLY_DISTRIBUTED or FIXED_WIDTH
 * (developers.google.com/docs/api/reference/rest/v1/documents#widthtype), and a new table
 * splits the width evenly, so a one-word "Price" column gets as much room as a column of
 * long notes. This estimates each column the way an HTML table's automatic layout does:
 * every column first gets its longest word, so no word is broken mid-way, and the rest of
 * the width goes to the columns whose longest line still does not fit, in proportion to
 * the shortfall. The result is then held between a minimum width and a maximum share.
 *
 * Text is measured by character count, not font metrics. shortcut: an average glyph width
 * for Docs' default 11pt Arial, so a column of wide glyphs (CJK, capitals) can still wrap
 * early; measure with real font metrics if that shows up in notes.
 *
 * Returns undefined when the table should keep Docs' default full-width layout: a callout,
 * whose one shaded cell is meant to span the page, or any table with a single column.
 */
export function tableColumnWidths(table: RenderedTable, availablePt: number): number[] | undefined {
  if (table.callout !== undefined) return undefined;
  const columns = Math.max(0, ...table.rows.map((row) => row.length));
  if (columns < 2 || !(availablePt > 0)) return undefined;

  const minContent = new Array<number>(columns).fill(0);
  const maxContent = new Array<number>(columns).fill(0);
  for (const row of table.rows) {
    row.forEach((cell, column) => {
      const measured = measureCell(cell);
      minContent[column] = Math.max(minContent[column]!, measured.longestWord);
      maxContent[column] = Math.max(maxContent[column]!, measured.longestLine);
    });
  }
  const toPt = (chars: number) => chars * AVERAGE_CHAR_PT + CELL_PADDING_PT;
  const preferred = autoLayout(minContent.map(toPt), maxContent.map(toPt), availablePt);

  // The floor gives way when there are too many columns to give each one MIN_COLUMN_PT.
  const floor = Math.min(MIN_COLUMN_PT, availablePt / columns);
  const cap = MAX_COLUMN_SHARE * availablePt;
  return fitBetween(preferred, floor, cap, availablePt).map((width) => Math.max(DOCS_MIN_WIDTH_PT, roundDown(width)));
}

/**
 * The text width of a US Letter page with Docs' default one-inch margins: 8.5in less 2in.
 * Used when the document does not say, and for a pageless document, whose text width
 * follows the reader's window and a per-viewer setting the API does not expose; this keeps
 * a table no wider than the page it would print on. shortcut: pageless tables get page
 * width, not window width; revisit if the API ever reports a pageless text width.
 */
export const DEFAULT_TEXT_WIDTH_PT = 468;

/** An average glyph of 11pt Arial, Docs' default body text, with a little room for bold headers. */
const AVERAGE_CHAR_PT = 6;
/** Docs' default cell padding is 5pt on the left and on the right. */
const CELL_PADDING_PT = 10;
/** About half an inch: narrow enough to give way to wide columns, wide enough for a short word. */
const MIN_COLUMN_PT = 36;
/** No single column takes more than this, so a column of long notes cannot squeeze the rest. */
const MAX_COLUMN_SHARE = 0.6;
/** The Docs API answers 400 for a column narrower than 5pt. */
const DOCS_MIN_WIDTH_PT = 5;
/** A date chip takes one index but shows a date such as "Dec 1, 2026". */
const DATE_CHIP_CHARS = 11;

function measureCell(cell: RenderedContent): { longestWord: number; longestLine: number } {
  let longestWord = cell.dates.length > 0 ? DATE_CHIP_CHARS : 0;
  let longestLine = 0;
  let lineStart = 0;
  for (const line of cell.text.split("\n")) {
    const lineEnd = lineStart + line.length;
    const chips = cell.dates.filter((date) => date.at >= lineStart && date.at <= lineEnd).length;
    // List nesting is written as leading tabs, which Docs turns into indent, not text.
    const visible = line.replace(/^\t+/, "");
    longestLine = Math.max(longestLine, visible.length + chips * (DATE_CHIP_CHARS + 1));
    for (const word of visible.split(/\s+/)) longestWord = Math.max(longestWord, word.length);
    lineStart = lineEnd + 1;
  }
  return { longestWord, longestLine };
}

/**
 * CSS 2.1's automatic table layout (w3.org/TR/CSS21/tables.html#auto-table-layout), reduced
 * to one row of columns: everything fits, only the words fit, or something in between.
 */
function autoLayout(min: readonly number[], max: readonly number[], available: number): number[] {
  const sumMin = sum(min);
  const sumMax = sum(max);
  // Room for every line on one line: share the spare width out in proportion to each column.
  if (sumMax <= available) return max.map((width) => width + (available - sumMax) * (width / sumMax));
  // Not even the words fit: scale them down together and let Docs wrap mid-word.
  if (sumMin >= available) return min.map((width) => width * (available / sumMin));
  const spare = available - sumMin;
  const shortfall = sumMax - sumMin;
  return min.map((width, index) => width + spare * ((max[index]! - width) / shortfall));
}

/**
 * Scales `widths` to sum to `total` while holding each between `floor` and `cap`. A column
 * that would cross a bound is pinned to it and the rest are rescaled, until none crosses.
 */
function fitBetween(widths: readonly number[], floor: number, cap: number, total: number): number[] {
  const pinned = new Array<number | undefined>(widths.length).fill(undefined);
  for (;;) {
    const free = widths.map((_, index) => index).filter((index) => pinned[index] === undefined);
    const remaining = total - sum(pinned.map((width) => width ?? 0));
    if (free.length === 0) return pinned.map((width) => width!);
    const freeWeight = sum(free.map((index) => widths[index]!));
    const scaled = new Map(free.map((index) => [
      index,
      freeWeight > 0 ? widths[index]! * (remaining / freeWeight) : remaining / free.length,
    ]));
    const over = free.filter((index) => scaled.get(index)! > cap);
    const under = free.filter((index) => scaled.get(index)! < floor);
    // Pin the too-wide first: that frees width, which may lift a too-narrow one clear of the floor.
    if (over.length > 0) for (const index of over) pinned[index] = cap;
    else if (under.length > 0) for (const index of under) pinned[index] = floor;
    else return widths.map((_, index) => pinned[index] ?? scaled.get(index)!);
  }
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Tenths of a point, rounded down so the columns never add up to more than the width. */
function roundDown(width: number): number {
  return Math.floor(width * 10) / 10;
}
