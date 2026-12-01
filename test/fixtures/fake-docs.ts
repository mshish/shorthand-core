import type { docs_v1 } from "@googleapis/docs";

/**
 * An in-memory Google Docs tab that applies the batchUpdate requests the Docs sink sends and
 * answers documents.get in the API's own JSON shape, so a test drives the real
 * `GoogleApiDocsClient` parse and the real index arithmetic of `requests.ts`.
 *
 * It models only what the sink uses, by the documented rules: indexes count UTF-16 units,
 * a date chip is one index, `insertTable` adds a newline before the table and the table
 * starts one index later, and a table's indexes are laid out as in the tables guide
 * (developers.google.com/docs/api/how-tos/tables). A request addressing an index the
 * model cannot place throws a 400, and a failed batch changes nothing, as the real API does.
 * It is a model, not the API: the live smoke test is what checks the model.
 */

type TextStyle = docs_v1.Schema$TextStyle;
type Unit = { ch: string; style: TextStyle } | { date: docs_v1.Schema$DateElementProperties; style: TextStyle };
type Para = { kind: "p"; units: Unit[]; namedStyleType: string; bullet?: { listId: string; nestingLevel: number } };
type Cell = { content: Para[]; style: docs_v1.Schema$TableCellStyle };
type Table = { kind: "t"; rows: Cell[][]; columns: docs_v1.Schema$TableColumnProperties[] };
type Elem = Para | Table;
type Placed = { para: Para; container: Elem[]; start: number; end: number };

const GLYPHS: Record<string, docs_v1.Schema$NestingLevel> = {
  BULLET_DISC_CIRCLE_SQUARE: { glyphSymbol: "●" },
  NUMBERED_DECIMAL_ALPHA_ROMAN: { glyphType: "DECIMAL" },
  BULLET_CHECKBOX: { glyphType: "GLYPH_TYPE_UNSPECIFIED" },
};

function apiError(status: number, message: string): Error {
  return Object.assign(new Error(message), { response: { status, headers: {} } });
}

const newline = (): Unit => ({ ch: "\n", style: {} });
const emptyPara = (): Para => ({ kind: "p", units: [newline()], namedStyleType: "NORMAL_TEXT" });

export class FakeDocs {
  body: Elem[] = [emptyPara()];
  lists: Record<string, docs_v1.Schema$List> = {};
  revision = 1;
  listCount = 0;
  readonly batches: docs_v1.Schema$Request[][] = [];
  /** Return an error status to fail the next batch with it, before anything is applied. */
  failBatch: ((requests: readonly docs_v1.Schema$Request[], batchNumber: number) => number | undefined) | undefined;

  constructor(readonly tabId = "owned", readonly documentId = "d1") {}

  get revisionId(): string {
    return `rev${this.revision}`;
  }

  resource(): { documents: Pick<docs_v1.Resource$Documents, "get" | "batchUpdate"> } {
    return {
      documents: {
        get: (async () => ({ data: this.document() })) as never,
        batchUpdate: (async (params: { requestBody: docs_v1.Schema$BatchUpdateDocumentRequest }) => {
          const requests = params.requestBody.requests ?? [];
          const status = this.failBatch?.(requests, this.batches.length);
          this.batches.push(requests);
          if (status !== undefined) throw apiError(status, `injected ${status}`);
          const target = params.requestBody.writeControl?.targetRevisionId;
          if (target !== undefined && target !== null && target !== this.revisionId) throw apiError(400, "revision mismatch");
          const saved = structuredClone({ body: this.body, lists: this.lists, listCount: this.listCount });
          try {
            for (const request of requests) this.#apply(request);
          } catch (error) {
            Object.assign(this, saved);
            throw apiError(400, (error as Error).message);
          }
          this.revision += 1;
          return { data: { writeControl: { requiredRevisionId: this.revisionId }, replies: [] } };
        }) as never,
      },
    };
  }

  /** Every table in the body as rows of cell text, for asserting what a reader would see. */
  tables(): string[][][] {
    return this.body.filter((elem): elem is Table => elem.kind === "t").map((table) =>
      table.rows.map((row) => row.map((cell) => cell.content.map(paraText).join("|"))));
  }

  #apply(request: docs_v1.Schema$Request): void {
    if (request.deleteContentRange) return this.#delete(range(request.deleteContentRange.range));
    if (request.insertText) return this.#insertText(request.insertText.location!.index!, request.insertText.text!);
    if (request.deleteParagraphBullets) {
      for (const placed of this.#paras(range(request.deleteParagraphBullets.range))) delete placed.para.bullet;
      return;
    }
    if (request.updateParagraphStyle) {
      const style = request.updateParagraphStyle.paragraphStyle!.namedStyleType!;
      for (const placed of this.#paras(range(request.updateParagraphStyle.range))) placed.para.namedStyleType = style;
      return;
    }
    if (request.updateTextStyle) return this.#updateTextStyle(request.updateTextStyle);
    if (request.createParagraphBullets) return this.#bullets(request.createParagraphBullets);
    if (request.insertTable) return this.#insertTable(request.insertTable);
    if (request.insertDate) {
      const properties = request.insertDate.dateElementProperties ?? {};
      // The live API's own rule, found by the smoke test.
      if (properties.timeZoneId && properties.timeFormat !== "TIME_FORMAT_HOUR_MINUTE_TIMEZONE") {
        throw new Error("Time zone ID must be unset if time format is not TIME_FORMAT_HOUR_MINUTE_TIMEZONE.");
      }
      return this.#insertUnit(request.insertDate.location!.index!, { date: { ...properties }, style: {} });
    }
    if (request.updateTableCellStyle) return this.#cellStyle(request.updateTableCellStyle);
    if (request.updateTableColumnProperties) return this.#columnProperties(request.updateTableColumnProperties);
    if (request.updateDocumentTabProperties) return;
    throw new Error(`fake does not model ${Object.keys(request)[0]}`);
  }

  /** Every paragraph with its index range, tables walked as the tables guide lays them out. */
  #placed(): Placed[] {
    const out: Placed[] = [];
    const walk = (container: Elem[], start: number): number => {
      let pos = start;
      for (const elem of container) {
        if (elem.kind === "p") {
          out.push({ para: elem, container, start: pos, end: pos + elem.units.length });
          pos += elem.units.length;
        } else {
          pos += 1;
          for (const row of elem.rows) {
            pos += 1;
            for (const cell of row) pos = walk(cell.content as Elem[], pos + 1);
          }
          pos += 1;
        }
      }
      return pos;
    };
    walk(this.body, 1);
    return out;
  }

  #tableStarts(): Map<number, Table> {
    const starts = new Map<number, Table>();
    const walk = (container: Elem[], start: number): number => {
      let pos = start;
      for (const elem of container) {
        if (elem.kind === "p") {
          pos += elem.units.length;
          continue;
        }
        starts.set(pos, elem);
        pos += 1;
        for (const row of elem.rows) {
          pos += 1;
          for (const cell of row) pos = walk(cell.content as Elem[], pos + 1);
        }
        pos += 1;
      }
      return pos;
    };
    walk(this.body, 1);
    return starts;
  }

  #paras([start, end]: [number, number]): Placed[] {
    if (end <= start) throw new Error(`empty range ${start}..${end}`);
    return this.#placed().filter((placed) => placed.start < end && placed.end > start);
  }

  #at(index: number): Placed {
    const placed = this.#placed().find((entry) => entry.start <= index && index < entry.end);
    if (placed === undefined) throw new Error(`index ${index} is not inside a paragraph`);
    return placed;
  }

  #insertUnit(index: number, unit: Unit): void {
    const placed = this.#at(index);
    const offset = index - placed.start;
    const neighbour = placed.para.units[offset > 0 ? offset - 1 : offset]!;
    placed.para.units.splice(offset, 0, { ...unit, style: { ...neighbour.style, ...unit.style } } as Unit);
  }

  #insertText(index: number, text: string): void {
    const placed = this.#at(index);
    const offset = index - placed.start;
    const neighbour = placed.para.units[offset > 0 ? offset - 1 : offset]!;
    // One unit per UTF-16 code unit, as Docs counts indexes: an emoji takes two.
    const units: Unit[] = [];
    for (let i = 0; i < text.length; i += 1) units.push({ ch: text[i]!, style: { ...neighbour.style } });
    placed.para.units.splice(offset, 0, ...units);
    this.#split(placed);
  }

  /** Splits a paragraph at each newline that is not its last unit; each half keeps its style. */
  #split(placed: Placed): void {
    const parts: Para[] = [];
    let current: Unit[] = [];
    for (const unit of placed.para.units) {
      current.push(unit);
      if ("ch" in unit && unit.ch === "\n") {
        parts.push({ ...placed.para, units: current, ...(placed.para.bullet ? { bullet: { ...placed.para.bullet } } : {}) });
        current = [];
      }
    }
    if (current.length > 0) throw new Error("paragraph lost its final newline");
    placed.container.splice(placed.container.indexOf(placed.para), 1, ...parts);
  }

  #delete([start, end]: [number, number]): void {
    let pos = 1;
    const kept: Elem[] = [];
    let carry: Unit[] | undefined;
    for (const elem of this.body) {
      const size = elem.kind === "p" ? elem.units.length : tableSize(elem);
      const [elemStart, elemEnd] = [pos, pos + size];
      pos = elemEnd;
      if (elemEnd <= start || elemStart >= end) {
        if (carry !== undefined && elem.kind === "p") {
          elem.units = [...carry, ...elem.units];
          carry = undefined;
        }
        kept.push(elem);
        continue;
      }
      if (elem.kind === "t") {
        if (elemStart < start || elemEnd > end) throw new Error("a delete may not cut through a table");
        continue;
      }
      const before = elem.units.slice(0, Math.max(0, start - elemStart));
      const after = elem.units.slice(Math.max(0, end - elemStart));
      if (after.length === 0) {
        carry = [...(carry ?? []), ...before];
        continue;
      }
      elem.units = [...(carry ?? []), ...before, ...after];
      carry = undefined;
      kept.push(elem);
    }
    if (carry !== undefined) throw new Error("a delete may not remove the body's final newline");
    this.body = kept;
  }

  #updateTextStyle(update: docs_v1.Schema$UpdateTextStyleRequest): void {
    const [start, end] = range(update.range);
    const fields = (update.fields ?? "").split(",");
    for (const placed of this.#paras([start, end])) {
      placed.para.units.forEach((unit, offset) => {
        const index = placed.start + offset;
        if (index < start || index >= end) return;
        for (const field of fields) {
          const value = (update.textStyle as Record<string, unknown>)[field];
          if (value === undefined) delete (unit.style as Record<string, unknown>)[field];
          else (unit.style as Record<string, unknown>)[field] = structuredClone(value);
        }
      });
    }
  }

  #bullets(create: docs_v1.Schema$CreateParagraphBulletsRequest): void {
    const glyph = GLYPHS[create.bulletPreset!];
    if (glyph === undefined) throw new Error(`fake does not model preset ${create.bulletPreset}`);
    const listId = `list${++this.listCount}`;
    this.lists[listId] = { listProperties: { nestingLevels: Array.from({ length: 9 }, () => ({ ...glyph })) } };
    for (const placed of this.#paras(range(create.range))) {
      let tabs = 0;
      while ("ch" in placed.para.units[tabs]! && (placed.para.units[tabs] as { ch: string }).ch === "\t") tabs += 1;
      placed.para.units.splice(0, tabs);
      placed.para.bullet = { listId, nestingLevel: tabs };
    }
  }

  #insertTable(insert: docs_v1.Schema$InsertTableRequest): void {
    const index = insert.location!.index!;
    this.#insertText(index, "\n");
    // The paragraph the new newline closed ends at index + 1; the table goes right after it.
    const closed = this.#placed().find((placed) => placed.end === index + 1)!;
    const cell = (): Cell => ({ content: [emptyPara()], style: {} });
    const table: Table = {
      kind: "t",
      rows: Array.from({ length: insert.rows! }, () => Array.from({ length: insert.columns! }, cell)),
      columns: Array.from({ length: insert.columns! }, () => ({ widthType: "EVENLY_DISTRIBUTED" })),
    };
    closed.container.splice(closed.container.indexOf(closed.para) + 1, 0, table);
  }

  #cellStyle(update: docs_v1.Schema$UpdateTableCellStyleRequest): void {
    const table = this.#tableStarts().get(update.tableStartLocation!.index!);
    if (table === undefined) throw new Error(`no table starts at ${update.tableStartLocation!.index}`);
    for (const row of table.rows) {
      for (const cell of row) {
        for (const field of (update.fields ?? "").split(",")) {
          (cell.style as Record<string, unknown>)[field] = structuredClone((update.tableCellStyle as Record<string, unknown>)[field]);
        }
      }
    }
  }

  /** The documented rules: a width under 5pt is a 400, and no indices means every column. */
  #columnProperties(update: docs_v1.Schema$UpdateTableColumnPropertiesRequest): void {
    const table = this.#tableStarts().get(update.tableStartLocation!.index!);
    if (table === undefined) throw new Error(`no table starts at ${update.tableStartLocation!.index}`);
    const width = update.tableColumnProperties?.width?.magnitude;
    if (width !== undefined && width !== null && width < 5) throw new Error("column width is less than 5 points");
    const indices = update.columnIndices?.length ? update.columnIndices : table.columns.map((_, index) => index);
    for (const index of indices) {
      if (table.columns[index] === undefined) throw new Error(`no column ${index}`);
      for (const field of (update.fields ?? "").split(",")) {
        (table.columns[index] as Record<string, unknown>)[field] = structuredClone((update.tableColumnProperties as Record<string, unknown>)[field]);
      }
    }
  }

  /** Each table's column properties, for asserting the widths a write set. */
  columnWidths(): (number | undefined)[][] {
    return this.body.filter((elem): elem is Table => elem.kind === "t").map((table) =>
      table.columns.map((column) => (column.widthType === "FIXED_WIDTH" ? column.width?.magnitude ?? undefined : undefined)));
  }

  /** US Letter with one-inch margins, the API's own shape; set to PAGELESS to model a pageless doc. */
  documentStyle: docs_v1.Schema$DocumentStyle = {
    pageSize: { width: { magnitude: 612, unit: "PT" }, height: { magnitude: 792, unit: "PT" } },
    marginLeft: { magnitude: 72, unit: "PT" },
    marginRight: { magnitude: 72, unit: "PT" },
    documentFormat: { documentMode: "PAGES" },
  };

  document(): docs_v1.Schema$Document {
    const content: docs_v1.Schema$StructuralElement[] = [{ startIndex: 0, endIndex: 1, sectionBreak: {} }];
    const emit = (container: Elem[], start: number, into: docs_v1.Schema$StructuralElement[]): number => {
      let pos = start;
      for (const elem of container) {
        if (elem.kind === "p") {
          into.push({ startIndex: pos, endIndex: pos + elem.units.length, paragraph: paragraphJson(elem) });
          pos += elem.units.length;
          continue;
        }
        const tableStart = pos;
        pos += 1;
        const tableRows = elem.rows.map((row) => {
          const rowStart = pos;
          pos += 1;
          const tableCells = row.map((cell) => {
            const cellStart = pos;
            const cellContent: docs_v1.Schema$StructuralElement[] = [];
            pos = emit(cell.content, pos + 1, cellContent);
            return { startIndex: cellStart, endIndex: pos, content: cellContent, tableCellStyle: structuredClone(cell.style) };
          });
          return { startIndex: rowStart, endIndex: pos, tableCells };
        });
        pos += 1;
        into.push({
          startIndex: tableStart,
          endIndex: pos,
          table: { rows: elem.rows.length, columns: elem.rows[0]?.length ?? 0, tableRows, tableStyle: { tableColumnProperties: structuredClone(elem.columns) } },
        });
      }
      return pos;
    };
    emit(this.body, 1, content);
    return {
      documentId: this.documentId,
      revisionId: this.revisionId,
      tabs: [{ tabProperties: { tabId: this.tabId }, documentTab: { body: { content }, lists: structuredClone(this.lists), documentStyle: structuredClone(this.documentStyle) }, childTabs: [] }],
    };
  }
}

function tableSize(table: Table): number {
  return 2 + table.rows.reduce((total, row) => total + 1 + row.reduce((sum, cell) => sum + 1 + cell.content.reduce((n, para) => n + para.units.length, 0), 0), 0);
}

function range(value: docs_v1.Schema$Range | undefined): [number, number] {
  return [value!.startIndex!, value!.endIndex!];
}

function paraText(para: Para): string {
  return para.units.map((unit) => ("ch" in unit ? unit.ch : `[date ${unit.date.timestamp}]`)).join("").replace(/\n$/, "");
}

function paragraphJson(para: Para): docs_v1.Schema$Paragraph {
  const elements: docs_v1.Schema$ParagraphElement[] = [];
  for (const unit of para.units) {
    if ("date" in unit) {
      const shown = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: unit.date.timeZoneId ?? "UTC" }).format(new Date(unit.date.timestamp!));
      elements.push({ dateElement: { dateElementProperties: { ...unit.date, displayText: shown }, textStyle: structuredClone(unit.style) } });
      continue;
    }
    const last = elements.at(-1);
    if (last?.textRun && JSON.stringify(last.textRun.textStyle) === JSON.stringify(unit.style)) last.textRun.content += unit.ch;
    else elements.push({ textRun: { content: unit.ch, textStyle: structuredClone(unit.style) } });
  }
  return {
    elements,
    paragraphStyle: { namedStyleType: para.namedStyleType },
    ...(para.bullet ? { bullet: { ...para.bullet } } : {}),
  };
}
