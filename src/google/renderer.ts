import { Marked, type Token, type TokenizerExtension, type Tokens } from "marked";
import type { Section } from "../note/markers.js";

/** The Docs list style a rendered list block gets. One block is one Docs list. */
export type ListPreset = "bullet" | "numbered" | "checkbox";

export type StyleSpanKind =
  | { kind: "heading"; level: 1 | 2 | 3 }
  /**
   * One whole list block. Its paragraphs carry their nesting as leading tab
   * characters, which `createParagraphBullets` reads and then removes.
   */
  | { kind: "list"; preset: ListPreset }
  | { kind: "bold" }
  | { kind: "italic" }
  | { kind: "strikethrough" }
  | { kind: "highlight" }
  | { kind: "link"; url: string }
  /** Small grey text, for the status lines above the notes. */
  | { kind: "muted" };

export type StyleSpan = Readonly<{
  start: number;
  end: number;
  style: StyleSpanKind;
}>;

/**
 * A date chip, written `@date(YYYY-MM-DD)`. It takes no characters in `text`: `at` is the
 * offset the chip goes in front of, and Docs gives the chip one index of its own.
 */
export type DateMark = Readonly<{ at: number; date: string }>;

/** Text with the styles and date chips placed in it. A table cell is one of these. */
export type RenderedContent = Readonly<{
  text: string;
  spans: readonly StyleSpan[];
  dates: readonly DateMark[];
}>;

/** The callout types the Docs sink can tell apart again on read-back, one fill colour each. */
export type CalloutType = "summary" | "info" | "tip" | "success" | "warning" | "question";

export type RgbColor = Readonly<{ red: number; green: number; blue: number }>;

/**
 * Light fills, distinct enough per type that read-back can map a cell's colour to the type.
 * The colour is the only thing in the doc that says which callout a shaded box was.
 */
export const CALLOUT_FILLS: Readonly<Record<CalloutType, RgbColor>> = {
  summary: { red: 0.91, green: 0.941, blue: 0.996 },
  info: { red: 0.945, green: 0.953, blue: 0.957 },
  tip: { red: 0.878, green: 0.969, blue: 0.98 },
  success: { red: 0.902, green: 0.957, blue: 0.918 },
  warning: { red: 0.996, green: 0.969, blue: 0.878 },
  question: { red: 0.953, green: 0.91, blue: 0.992 },
};

/** Obsidian's other callout names, folded onto the six fills. Anything unknown is info. */
const CALLOUT_ALIASES: Readonly<Record<string, CalloutType>> = {
  abstract: "summary", tldr: "summary",
  note: "info", todo: "info", quote: "info", cite: "info", example: "info",
  hint: "tip", important: "tip",
  check: "success", done: "success",
  caution: "warning", attention: "warning", danger: "warning", error: "warning", failure: "warning",
  fail: "warning", missing: "warning", bug: "warning",
  help: "question", faq: "question",
};

/**
 * A table, or a callout drawn as a shaded one-cell table. `at` is the offset of the empty
 * paragraph that stands in for it in `text`: the table is inserted there in the first
 * write, and its cells are filled in a second one (see `tab-writer.ts`).
 */
export type RenderedTable = Readonly<{
  at: number;
  rows: readonly (readonly RenderedContent[])[];
  callout?: CalloutType;
}>;

export type RenderedSections = RenderedContent & Readonly<{ tables: readonly RenderedTable[] }>;

/** Docs nests lists up to nine levels deep (nesting levels 0 to 8). */
const MAX_LIST_DEPTH = 8;

/** Task markers for a task inside a list that is not all tasks (so not a Docs checklist). */
export const OPEN_TASK_GLYPH = "☐ ";
export const DONE_TASK_GLYPH = "☑ ";

const CALLOUT_LINE = /^\s*\[!([^\]\n]+)\][+-]?[ \t]*(.*)$/;

const highlightExtension: TokenizerExtension = {
  name: "highlight",
  level: "inline",
  start: (src) => src.indexOf("=="),
  tokenizer(src) {
    const match = /^==(?=\S)([^=\n]*?\S)==/.exec(src);
    if (match === null) return undefined;
    return { type: "highlight", raw: match[0], text: match[1]!, tokens: this.lexer.inlineTokens(match[1]!) };
  },
  childTokens: ["tokens"],
};

const dateExtension: TokenizerExtension = {
  name: "date",
  level: "inline",
  start: (src) => src.indexOf("@date("),
  tokenizer(src) {
    const match = /^@date\((\d{4}-\d{2}-\d{2})\)/.exec(src);
    if (match === null || !isCalendarDate(match[1]!)) return undefined;
    return { type: "date", raw: match[0], date: match[1]! };
  },
};

/**
 * Its own instance, never the shared `marked`: `==highlight==` and `@date(...)` are this
 * renderer's syntax, and registering them globally would change how every other caller of
 * `marked` in the process lexes Markdown.
 */
const docsMarked = new Marked({ extensions: [highlightExtension, dateExtension] });

/**
 * Renders a Section[] (the same {heading, markdown} shape the Markdown sink
 * consumes) into a flat plain-text string plus a list of style spans located
 * by UTF-16 code-unit offset into that string. `requests.ts` turns each span
 * into a Google Docs API request.
 *
 * Supported Markdown, matching the Google Docs presentation the prompt asks for
 * (`GOOGLE_DOCS_PRESENTATION` in `src/agent/contract.ts`): paragraphs, bulleted,
 * numbered and nested lists, task lists (a list of only tasks becomes a Docs
 * checklist, and a done task is struck through), level-three headings, tables,
 * Obsidian callouts (a shaded one-cell table), bold, italic, strikethrough,
 * `==highlight==` and link runs, and `@date(YYYY-MM-DD)` date chips.
 *
 * Anything else an LLM-produced Section.markdown may contain is degraded rather
 * than thrown on: a plain blockquote keeps its text, a table inside a callout
 * becomes a list of rows, code keeps its text, and `[[wikilink]]` loses its markers.
 */
export function renderSections(
  sections: readonly Section[],
  /**
   * Inline-Markdown lines written muted above the first section. They come before any
   * level-one or level-two heading, so `parseTabToSections` never reads them back as notes.
   */
  preamble: readonly string[] = [],
): RenderedSections {
  const out = new Output(true);
  for (const line of preamble) {
    const start = out.length;
    renderInline(inlineTokensOf(line), out);
    if (out.length === start) continue;
    out.spans.push({ start, end: out.length, style: { kind: "muted" } });
    out.append("\n");
  }
  for (const section of sections) {
    const headingStart = out.length;
    out.append(section.heading);
    out.spans.push({ start: headingStart, end: out.length, style: { kind: "heading", level: 2 } });
    out.append("\n");
    renderBlocks(docsMarked.lexer(section.markdown), out);
  }
  return out.result();
}

class Output {
  text = "";
  readonly spans: StyleSpan[] = [];
  readonly dates: DateMark[] = [];
  readonly tables: RenderedTable[] = [];
  /** False inside a table cell or callout: this renderer keeps tables one level deep. */
  constructor(readonly allowTables: boolean) {}
  get length(): number {
    return this.text.length;
  }
  append(chunk: string): void {
    this.text += chunk;
  }
  /** Drops everything from `offset` on, with any span, date or table that started there. */
  truncate(offset: number): void {
    this.text = this.text.slice(0, offset);
    dropFrom(this.spans, (span) => span.start >= offset);
    dropFrom(this.dates, (date) => date.at >= offset);
    dropFrom(this.tables, (table) => table.at >= offset);
  }
  content(): RenderedContent {
    return { text: this.text, spans: this.spans, dates: this.dates };
  }
  result(): RenderedSections {
    return { ...this.content(), tables: this.tables };
  }
}

function dropFrom<T>(list: T[], drop: (item: T) => boolean): void {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (drop(list[index]!)) list.splice(index, 1);
  }
}

function renderBlocks(tokens: readonly Token[], out: Output): void {
  for (const token of tokens) renderBlockToken(token, out);
}

function renderBlockToken(token: Token, out: Output): void {
  switch (token.type) {
    case "paragraph":
      renderParagraph((token as Tokens.Paragraph).tokens, out);
      return;
    case "heading": {
      // The host owns levels one and two (each section's own heading), and
      // `parseTabToSections` starts a new section at either, so every heading
      // inside a body is a level-three subsection.
      const start = out.length;
      renderInline((token as Tokens.Heading).tokens, out);
      if (out.length === start) return;
      out.spans.push({ start, end: out.length, style: { kind: "heading", level: 3 } });
      out.append("\n");
      return;
    }
    case "list":
      renderList(token as Tokens.List, out);
      return;
    case "blockquote":
      renderBlockquote(token as Tokens.Blockquote, out);
      return;
    case "table":
      if (out.allowTables) renderTable(token as Tokens.Table, out);
      else renderTableAsList(token as Tokens.Table, out);
      return;
    case "code":
      for (const line of (token as Tokens.Code).text.split("\n")) {
        if (line.trim().length === 0) continue;
        out.append(line);
        out.append("\n");
      }
      return;
    // marked emits a "space" token for the blank line between blocks. It
    // carries no content; rendering it would add a spurious empty paragraph on
    // every write and break unchanged-detection idempotence.
    case "space":
    case "hr":
      return;
    default: {
      // Anything else (raw HTML and the like): plain text, and nothing at all
      // when that text is empty, for the same reason as "space" above.
      const flattened = token.raw.replace(/[*_`>#|]/g, "").trim();
      if (flattened.length === 0) return;
      out.append(flattened);
      out.append("\n");
    }
  }
}

function renderParagraph(tokens: readonly Token[] | undefined, out: Output): void {
  const start = out.length;
  const datesBefore = out.dates.length;
  renderInline(tokens ?? [], out);
  if (out.length === start && out.dates.length === datesBefore) return;
  out.append("\n");
}

/**
 * An Obsidian callout (`> [!warning] Title`) becomes a shaded one-cell table holding its
 * title in bold and then its body. A plain blockquote, or a callout where a table cannot
 * go, keeps its content as ordinary paragraphs.
 */
function renderBlockquote(quote: Tokens.Blockquote, out: Output): void {
  const [firstLine = "", ...rest] = quote.text.split("\n");
  const marker = CALLOUT_LINE.exec(firstLine);
  if (marker === null) {
    renderBlocks(docsMarked.lexer(quote.text), out);
    return;
  }
  const title = marker[2]!.trim();
  const cell = new Output(false);
  if (title.length > 0) {
    const start = cell.length;
    renderInline(inlineTokensOf(title), cell);
    if (cell.length > start) {
      cell.spans.push({ start, end: cell.length, style: { kind: "bold" } });
      cell.append("\n");
    }
  }
  renderBlocks(docsMarked.lexer(rest.join("\n")), cell);
  if (cell.length === 0) return;
  if (!out.allowTables) {
    appendContent(out, cell.content());
    return;
  }
  out.tables.push({ at: out.length, rows: [[cell.content()]], callout: calloutType(marker[1]!) });
  out.append("\n");
}

export function calloutType(name: string): CalloutType {
  const key = name.trim().toLowerCase();
  if (Object.hasOwn(CALLOUT_FILLS, key)) return key as CalloutType;
  return CALLOUT_ALIASES[key] ?? "info";
}

/** Copies rendered content into `out` at its current end, moving its spans and dates with it. */
function appendContent(out: Output, content: RenderedContent): void {
  const base = out.length;
  out.append(content.text);
  for (const span of content.spans) out.spans.push({ ...span, start: span.start + base, end: span.end + base });
  for (const date of content.dates) out.dates.push({ ...date, at: date.at + base });
}

function inlineTokensOf(markdown: string): Token[] {
  return docsMarked.lexer(markdown).flatMap((token) => (token.type === "paragraph" ? (token as Tokens.Paragraph).tokens ?? [] : []));
}

function renderList(list: Tokens.List, out: Output): void {
  const items = list.items;
  const allTasks = items.length > 0 && items.every((item) => item.task);
  const preset: ListPreset = allTasks ? "checkbox" : list.ordered ? "numbered" : "bullet";
  const start = out.length;
  renderListItems(items, 0, preset === "checkbox", out);
  if (out.length === start) return;
  out.spans.push({ start, end: out.length, style: { kind: "list", preset } });
}

/**
 * One paragraph per item, prefixed with one tab per nesting level. A nested
 * list (marked emits it inside the item's own tokens) stays inside the same
 * Docs list one level deeper, so it takes the enclosing block's preset.
 */
function renderListItems(
  items: readonly Tokens.ListItem[],
  depth: number,
  checklist: boolean,
  out: Output,
): void {
  for (const item of items) {
    const { inlineTokens, nestedLists } = splitListItemTokens(item.tokens);
    const lineStart = out.length;
    out.append("\t".repeat(Math.min(depth, MAX_LIST_DEPTH)));
    const contentStart = out.length;
    if (item.task && !checklist) out.append(item.checked ? DONE_TASK_GLYPH : OPEN_TASK_GLYPH);
    const datesBefore = out.dates.length;
    renderInline(inlineTokens, out);
    if (out.length === contentStart && out.dates.length === datesBefore) {
      // An empty item (a stray "* " line) must not leave a paragraph of only
      // tabs: it would be an empty bullet. Its nested lists still render.
      out.truncate(lineStart);
    } else {
      // Docs draws a ticked checkbox struck through; the API cannot tick the
      // box itself, so a done task is struck through to say the same.
      if (item.task && item.checked && checklist && out.length > contentStart) {
        out.spans.push({ start: contentStart, end: out.length, style: { kind: "strikethrough" } });
      }
      out.append("\n");
    }
    for (const nested of nestedLists) renderListItems(nested.items, depth + 1, checklist, out);
  }
}

/** A Markdown table becomes a Docs table, its header row in bold. */
function renderTable(table: Tokens.Table, out: Output): void {
  const cell = (tokens: readonly Token[], header: boolean): RenderedContent => {
    const content = new Output(false);
    renderInline(tokens, content);
    if (header && content.length > 0) content.spans.push({ start: 0, end: content.length, style: { kind: "bold" } });
    return content.content();
  };
  const rows = [
    table.header.map((header) => cell(header.tokens, true)),
    ...table.rows.map((row) => table.header.map((_, index) => cell(row[index]?.tokens ?? [], false))),
  ];
  out.tables.push({ at: out.length, rows });
  out.append("\n");
}

/** Where a table cannot go (inside a callout): a bulleted list, one item per row, "**Header:** cell; ...". */
function renderTableAsList(table: Tokens.Table, out: Output): void {
  const start = out.length;
  for (const row of table.rows) {
    const lineStart = out.length;
    row.forEach((cell, index) => {
      const cellStart = out.length;
      const header = table.header[index];
      if (header !== undefined) renderInline(header.tokens, out);
      const hasLabel = out.length > cellStart;
      const labelEnd = out.length;
      if (hasLabel) out.append(": ");
      const valueStart = out.length;
      renderInline(cell.tokens, out);
      if (out.length === valueStart) {
        out.truncate(cellStart);
        return;
      }
      if (hasLabel) out.spans.push({ start: cellStart, end: labelEnd, style: { kind: "bold" } });
      out.append("; ");
    });
    if (out.length === lineStart) continue;
    out.text = out.text.slice(0, -2);
    out.append("\n");
  }
  if (out.length > start) out.spans.push({ start, end: out.length, style: { kind: "list", preset: "bullet" } });
}

/**
 * Splits a list item's tokens into its own inline content and any nested
 * list(s). Tight lists wrap an item's inline content in a "text" token whose
 * own .tokens holds the real inline tokens; loose lists wrap it in a
 * "paragraph" token instead. Both are unwrapped, or bold and link spans would
 * be lost and their Markdown syntax would leak into the doc. A task item's
 * leading "checkbox" token is dropped; the item's `task`/`checked` carry it.
 */
function splitListItemTokens(
  tokens: readonly Token[],
): { inlineTokens: Token[]; nestedLists: Tokens.List[] } {
  const inlineTokens: Token[] = [];
  const nestedLists: Tokens.List[] = [];
  for (const token of tokens) {
    if (token.type === "checkbox" || token.type === "space") continue;
    if (token.type === "list") {
      nestedLists.push(token as Tokens.List);
      continue;
    }
    // Two paragraphs in one item share its one Docs paragraph.
    if (inlineTokens.length > 0) inlineTokens.push({ type: "text", raw: " ", text: " " } as Tokens.Text);
    if (token.type === "paragraph") {
      inlineTokens.push(...((token as Tokens.Paragraph).tokens ?? []));
    } else if (token.type === "text" && "tokens" in token && token.tokens) {
      inlineTokens.push(...token.tokens);
    } else {
      inlineTokens.push(token);
    }
  }
  return { inlineTokens, nestedLists };
}

const STYLED_INLINE: Readonly<Record<string, StyleSpanKind>> = {
  strong: { kind: "bold" },
  em: { kind: "italic" },
  del: { kind: "strikethrough" },
  highlight: { kind: "highlight" },
};

function renderInline(tokens: readonly Token[], out: Output): void {
  for (const token of tokens) {
    const styled = STYLED_INLINE[token.type];
    if (styled !== undefined) {
      const start = out.length;
      renderInline((token as Tokens.Strong | Tokens.Em | Tokens.Del).tokens, out);
      if (out.length > start) out.spans.push({ start, end: out.length, style: styled });
    } else if (token.type === "date") {
      out.dates.push({ at: out.length, date: (token as Tokens.Generic).date as string });
    } else if (token.type === "link") {
      const link = token as Tokens.Link;
      const start = out.length;
      renderInline(link.tokens, out);
      if (out.length > start) out.spans.push({ start, end: out.length, style: { kind: "link", url: link.href } });
    } else if (token.type === "text" && "tokens" in token && token.tokens) {
      renderInline(token.tokens, out);
    } else if (token.type === "text" || token.type === "escape") {
      out.append(cleanText((token as Tokens.Text).text ?? token.raw));
    } else if (token.type === "codespan") {
      out.append((token as Tokens.Codespan).text);
    } else if (token.type === "br") {
      // A newline would end the paragraph (and, in a list, the item).
      out.append(" ");
    } else if (token.type === "image") {
      out.append((token as Tokens.Image).text);
    } else {
      // Any other inline construct (raw HTML and the like): its plain text
      // rather than silently dropping the content.
      out.append(inlineFallbackText(token));
    }
  }
}

/** Drops Obsidian-only inline markers: a stray `==highlight==` the lexer left as text, and `[[wikilink|alias]]`. */
function cleanText(text: string): string {
  return text
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, "$2")
    .replace(/\[\[([^\]\n]+)\]\]/g, "$1");
}

function inlineFallbackText(token: Token): string {
  const text = (token as { text?: unknown }).text;
  if (typeof text === "string") return text;
  return token.raw.replace(/[*_`>#|~[\]()!]/g, "").trim();
}

/** True for a real day: `@date(2026-02-30)` stays text rather than becoming a wrong chip. */
function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
