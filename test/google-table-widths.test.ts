import { describe, expect, test } from "bun:test";
import type { RenderedContent, RenderedTable } from "../src/google/renderer.js";
import { tableColumnWidths } from "../src/google/table-widths.js";

const cell = (text: string, dates: RenderedContent["dates"] = []): RenderedContent => ({ text, spans: [], dates });
const table = (...rows: string[][]): RenderedTable => ({ at: 0, rows: rows.map((row) => row.map((text) => cell(text))) });
const sum = (widths: readonly number[]) => widths.reduce((total, width) => total + width, 0);
const WIDTH = 468;

describe("tableColumnWidths", () => {
  test("a callout keeps the Docs full-width layout", () => {
    expect(tableColumnWidths({ at: 0, rows: [[cell("Risk\nVendor late")]], callout: "warning" }, WIDTH)).toBeUndefined();
  });

  test("a one-column table keeps the Docs full-width layout", () => {
    expect(tableColumnWidths(table(["Item"], ["A much longer item than the header"]), WIDTH)).toBeUndefined();
  });

  test("a lopsided table gives the long column most of the room, and every short header its word", () => {
    const notes = "Cheapest by a distance but the account manager could not commit to the Q3 delivery window and wants a call";
    const widths = tableColumnWidths(table(
      ["Vendor", "Price", "Delivery", "Notes"],
      ["Acme", "$1,200", "2 weeks", notes],
      ["Globex", "$950", "6 weeks", "Fine"],
    ), WIDTH)!;
    expect(widths).toHaveLength(4);
    expect(sum(widths)).toBeLessThanOrEqual(WIDTH);
    expect(sum(widths)).toBeGreaterThan(WIDTH - 1);
    const [vendor, price, delivery, longNotes] = widths as [number, number, number, number];
    expect(longNotes).toBeGreaterThan(vendor + price + delivery);
    // "Delivery" is 8 characters: room for it on one line at ~6pt a glyph plus padding.
    expect(delivery).toBeGreaterThanOrEqual(8 * 6 + 10);
    expect(price).toBeGreaterThanOrEqual(36);
  });

  test("a very long cell is held to 60% of the width", () => {
    const widths = tableColumnWidths(table(["Key", "Value"], ["a", "x ".repeat(400)]), WIDTH)!;
    expect(widths[1]).toBeCloseTo(0.6 * WIDTH, 0);
    expect(widths[1]).toBeLessThanOrEqual(0.6 * WIDTH);
    expect(sum(widths)).toBeGreaterThan(WIDTH - 1);
  });

  test("an empty column still gets the minimum, never the 5pt the API rejects below", () => {
    const widths = tableColumnWidths(table(["Owner", "", "Task"], ["Mike", "", "Send the deck to the board before Friday"]), WIDTH)!;
    expect(widths[1]).toBeGreaterThanOrEqual(36);
    expect(widths[1]).toBe(Math.min(...widths));
    expect(sum(widths)).toBeLessThanOrEqual(WIDTH);
  });

  test("an all-empty table splits evenly", () => {
    expect(tableColumnWidths(table(["", "", ""], ["", "", ""]), WIDTH)).toEqual([156, 156, 156]);
  });

  test("short content fills the width in proportion rather than leaving it unused", () => {
    const widths = tableColumnWidths(table(["A", "Bee"], ["1", "2"]), WIDTH)!;
    expect(sum(widths)).toBeGreaterThan(WIDTH - 1);
    expect(widths[1]).toBeGreaterThan(widths[0]!);
  });

  test("many columns share the width, each above the API minimum", () => {
    const header = Array.from({ length: 20 }, (_, index) => `Column ${index + 1}`);
    const widths = tableColumnWidths(table(header, header.map(() => "a reasonably long value here")), WIDTH)!;
    expect(widths).toHaveLength(20);
    expect(sum(widths)).toBeLessThanOrEqual(WIDTH);
    for (const width of widths) expect(width).toBeGreaterThanOrEqual(5);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
  });

  test("a column of date chips is sized for the chip, which takes no characters in the text", () => {
    const dated: RenderedTable = {
      at: 0,
      rows: [
        [cell("Due"), cell("Task")],
        [cell("", [{ at: 0, date: "2026-12-01" }]), cell("Ship the release notes to every customer on the list")],
      ],
    };
    expect(tableColumnWidths(dated, WIDTH)![0]).toBeGreaterThanOrEqual(11 * 6 + 10);
  });

  test("ragged rows are sized by their widest row", () => {
    expect(tableColumnWidths({ at: 0, rows: [[cell("a")], [cell("b"), cell("c")]] }, WIDTH)).toHaveLength(2);
  });
});
