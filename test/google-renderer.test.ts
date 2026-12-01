import { describe, expect, test } from "bun:test";
import type { Section } from "../src/note/markers.js";
import { renderSections } from "../src/google/renderer.js";

describe("renderSections", () => {
  test("renders a section heading as a level-2 heading span", () => {
    const sections: readonly Section[] = [{ heading: "Summary", markdown: "Shipped." }];
    const { text, spans } = renderSections(sections);
    expect(text).toContain("Summary");
    expect(text).toContain("Shipped.");
    const heading = spans.find((span) => span.style.kind === "heading");
    expect(heading).toBeDefined();
    expect(text.slice(heading!.start, heading!.end)).toBe("Summary");
  });

  test("renders a bullet list as one bullet list span over one paragraph per item", () => {
    const sections: readonly Section[] = [
      { heading: "Decisions", markdown: "- Ship Friday\n- Skip the retro\n" },
    ];
    const { text, spans } = renderSections(sections);
    expect(text).toBe("Decisions\nShip Friday\nSkip the retro\n");
    const lists = spans.filter((span) => span.style.kind === "list");
    expect(lists).toEqual([{ start: 10, end: text.length, style: { kind: "list", preset: "bullet" } }]);
  });

  test("renders bold runs located within the plain text", () => {
    const sections: readonly Section[] = [{ heading: "Notes", markdown: "This is **important**." }];
    const { text, spans } = renderSections(sections);
    const bold = spans.find((span) => span.style.kind === "bold");
    expect(bold).toBeDefined();
    expect(text.slice(bold!.start, bold!.end)).toBe("important");
  });

  test("renders links with the URL captured on the span", () => {
    const sections: readonly Section[] = [
      { heading: "Notes", markdown: "See [the doc](https://example.com/x)." },
    ];
    const { text, spans } = renderSections(sections);
    const link = spans.find((span) => span.style.kind === "link");
    expect(link).toBeDefined();
    expect(link!.style.kind === "link" && link!.style.url).toBe("https://example.com/x");
    expect(text.slice(link!.start, link!.end)).toBe("the doc");
  });

  test("UTF-16 offsets stay correct across a multi-unit emoji", () => {
    const sections: readonly Section[] = [
      { heading: "Notes", markdown: "🎉 **great** work" },
    ];
    const { text, spans } = renderSections(sections);
    const bold = spans.find((span) => span.style.kind === "bold");
    expect(bold).toBeDefined();
    expect(text.slice(bold!.start, bold!.end)).toBe("great");
  });

  test("multiple sections concatenate in order, each with its own heading span", () => {
    const sections: readonly Section[] = [
      { heading: "Summary", markdown: "First." },
      { heading: "Decisions", markdown: "Second." },
    ];
    const { text, spans } = renderSections(sections);
    expect(text.indexOf("Summary")).toBeLessThan(text.indexOf("Decisions"));
    expect(spans.filter((span) => span.style.kind === "heading")).toHaveLength(2);
  });

  test("renders a bold run inside a loose bullet list item", () => {
    // A blank line between "- " items makes the list "loose": marked wraps
    // each item's content in a full "paragraph" token instead of the
    // tight-list "text" wrapper, which previously fell through to a raw-text
    // fallback and leaked "**Ship**" verbatim with no bold span.
    const sections: readonly Section[] = [
      { heading: "Decisions", markdown: "- **Ship** Friday\n\n- Skip the retro\n" },
    ];
    const { text, spans } = renderSections(sections);
    expect(text).not.toContain("**");
    const bold = spans.find((span) => span.style.kind === "bold");
    expect(bold).toBeDefined();
    expect(text.slice(bold!.start, bold!.end)).toBe("Ship");
    expect(text).toBe("Decisions\nShip Friday\nSkip the retro\n");
    expect(spans.filter((span) => span.style.kind === "list")).toHaveLength(1);
  });

  test("renders a link inside a loose bullet list item", () => {
    const sections: readonly Section[] = [
      {
        heading: "Decisions",
        markdown: "- See [the doc](https://example.com/x)\n\n- Skip the retro\n",
      },
    ];
    const { text, spans } = renderSections(sections);
    expect(text).not.toContain("[the doc]");
    expect(text).not.toContain("(https://example.com/x)");
    const link = spans.find((span) => span.style.kind === "link");
    expect(link).toBeDefined();
    expect(link!.style.kind === "link" && link!.style.url).toBe("https://example.com/x");
    expect(text.slice(link!.start, link!.end)).toBe("the doc");
    expect(spans.filter((span) => span.style.kind === "list")).toHaveLength(1);
  });

  test("a blank line between paragraphs does not create a spurious empty paragraph", () => {
    // Regression: marked emits a "space" token for the blank line between block
    // tokens. It used to fall through the generic fallback branch and append an
    // empty paragraph, which broke unchanged-detection idempotence for any
    // ordinary multi-paragraph section body.
    const sections: readonly Section[] = [{ heading: "Notes", markdown: "One.\n\nTwo." }];
    const { text } = renderSections(sections);
    expect(text).not.toContain("\n\n");
    expect(text).toBe("Notes\nOne.\nTwo.\n");
  });

  test("an empty bullet list item produces no paragraph and no zero-length span", () => {
    const sections: readonly Section[] = [
      { heading: "Decisions", markdown: "- \n- x\n" },
    ];
    const { text, spans } = renderSections(sections);
    expect(text).toBe("Decisions\nx\n");
    expect(spans.every((span) => span.end > span.start)).toBe(true);
  });

  test("nests a nested list one tab deeper inside the same list block", () => {
    const sections: readonly Section[] = [
      { heading: "Notes", markdown: "* Top item\n  * Nested item\n    * Deeper\n* Another top\n" },
    ];
    const { text, spans } = renderSections(sections);
    expect(text).toBe("Notes\nTop item\n\tNested item\n\t\tDeeper\nAnother top\n");
    expect(spans.filter((span) => span.style.kind === "list")).toHaveLength(1);
  });

  test("an ordered list becomes a numbered list", () => {
    const { spans } = renderSections([{ heading: "Steps", markdown: "1. One\n2. Two\n" }]);
    expect(spans.find((span) => span.style.kind === "list")!.style).toEqual({ kind: "list", preset: "numbered" });
  });

  test("a list of only tasks becomes a checklist, with done tasks struck through", () => {
    const { text, spans } = renderSections([
      { heading: "Actions", markdown: "* [ ] **Mike** to send the deck\n* [x] Book the room\n" },
    ]);
    expect(text).toBe("Actions\nMike to send the deck\nBook the room\n");
    expect(spans.find((span) => span.style.kind === "list")!.style).toEqual({ kind: "list", preset: "checkbox" });
    const struck = spans.filter((span) => span.style.kind === "strikethrough");
    expect(struck.map((span) => text.slice(span.start, span.end))).toEqual(["Book the room"]);
  });

  test("a task inside an ordinary list keeps a box glyph instead of its brackets", () => {
    const { text } = renderSections([{ heading: "Notes", markdown: "* An idea\n* [ ] A task\n* [x] Done\n" }]);
    expect(text).toBe("Notes\nAn idea\n\u2610 A task\n\u2611 Done\n");
  });

  test("separate list blocks get separate list spans", () => {
    const { spans } = renderSections([{ heading: "Notes", markdown: "* a\n\nText.\n\n1. b\n" }]);
    const presets = spans.flatMap((span) => (span.style.kind === "list" ? [span.style.preset] : []));
    expect(presets).toEqual(["bullet", "numbered"]);
  });

  test("italic and strikethrough runs get their own spans", () => {
    const { text, spans } = renderSections([{ heading: "Notes", markdown: "An *idea* and ~~a plan~~." }]);
    expect(text).toBe("Notes\nAn idea and a plan.\n");
    const kinds = spans.map((span) => `${span.style.kind}:${text.slice(span.start, span.end)}`);
    expect(kinds).toContain("italic:idea");
    expect(kinds).toContain("strikethrough:a plan");
  });

  test("a heading inside a section body becomes a level-3 heading", () => {
    const { text, spans } = renderSections([{ heading: "Notes", markdown: "## Sub\n\nBody." }]);
    expect(text).toBe("Notes\nSub\nBody.\n");
    const levels = spans.flatMap((span) => (span.style.kind === "heading" ? [span.style.level] : []));
    expect(levels).toEqual([2, 3]);
  });

  test("a wikilink keeps only its text", () => {
    const { text } = renderSections([{ heading: "Notes", markdown: "Notes for [[Project Plan]] and [[Q1|the quarter]]." }]);
    expect(text).toBe("Notes\nNotes for Project Plan and the quarter.\n");
  });

  test("==highlight== becomes a highlight span, with other styling inside it", () => {
    const { text, spans } = renderSections([{ heading: "Notes", markdown: "A ==**key** date== here." }]);
    expect(text).toBe("Notes\nA key date here.\n");
    const highlight = spans.find((span) => span.style.kind === "highlight")!;
    expect(text.slice(highlight.start, highlight.end)).toBe("key date");
    expect(spans.some((span) => span.style.kind === "bold" && text.slice(span.start, span.end) === "key")).toBe(true);
  });

  test("@date(YYYY-MM-DD) becomes a date mark that takes no text, inside a checklist item", () => {
    const { text, dates, spans } = renderSections([{ heading: "Actions", markdown: "* [ ] Send the quote by @date(2026-12-04)\n* [ ] @date(2026-12-09) review" }]);
    expect(text).toBe("Actions\nSend the quote by \n review\n");
    expect(dates).toEqual([{ at: 26, date: "2026-12-04" }, { at: 27, date: "2026-12-09" }]);
    expect(spans.find((span) => span.style.kind === "list")).toMatchObject({ start: 8, end: text.length, style: { preset: "checkbox" } });
  });

  test("an impossible date stays text instead of becoming a wrong chip", () => {
    const { text, dates } = renderSections([{ heading: "Notes", markdown: "On @date(2026-02-30)." }]);
    expect(text).toBe("Notes\nOn @date(2026-02-30).\n");
    expect(dates).toEqual([]);
  });

  test("a table becomes an empty placeholder paragraph plus a table with its header in bold", () => {
    const { text, tables } = renderSections([{ heading: "Owners", markdown: "Who does what:\n\n| Owner | Task |\n|---|---|\n| **Mike** | Deck by @date(2026-12-04) |\n| Priya |\n\nAfter." }]);
    expect(text).toBe("Owners\nWho does what:\n\nAfter.\n");
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.at).toBe(22);
    expect(table.callout).toBeUndefined();
    expect(table.rows.map((row) => row.map((cell) => cell.text))).toEqual([["Owner", "Task"], ["Mike", "Deck by "], ["Priya", ""]]);
    expect(table.rows[0]![0]!.spans).toEqual([{ start: 0, end: 5, style: { kind: "bold" } }]);
    expect(table.rows[1]![1]!.dates).toEqual([{ at: 8, date: "2026-12-04" }]);
  });

  test("a callout becomes a shaded one-cell table holding its title in bold and its body", () => {
    const { text, tables } = renderSections([{ heading: "Risks", markdown: "> [!danger] Vendor risk\n> The vendor may **slip**.\n> * Ask for dates" }]);
    expect(text).toBe("Risks\n\n");
    const callout = tables[0]!;
    expect(callout.callout).toBe("warning");
    expect(callout.rows).toHaveLength(1);
    const cell = callout.rows[0]![0]!;
    expect(cell.text).toBe("Vendor risk\nThe vendor may slip.\nAsk for dates\n");
    expect(cell.spans).toContainEqual({ start: 0, end: 11, style: { kind: "bold" } });
    expect(cell.spans).toContainEqual({ start: 33, end: 47, style: { kind: "list", preset: "bullet" } });
  });

  test("a table inside a callout falls back to a list of rows, since tables are kept one level deep", () => {
    const { tables } = renderSections([{ heading: "Notes", markdown: "> [!info]\n> | Owner | Task |\n> |---|---|\n> | Mike | Deck |" }]);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.rows[0]![0]!.text).toBe("Owner: Mike; Task: Deck\n");
  });

  test("a plain blockquote keeps its text as paragraphs", () => {
    const { text, tables } = renderSections([{ heading: "Notes", markdown: "> Just a quote." }]);
    expect(text).toBe("Notes\nJust a quote.\n");
    expect(tables).toEqual([]);
  });

});
