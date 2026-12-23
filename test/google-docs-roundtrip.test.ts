import { describe, expect, test } from "bun:test";
import { GoogleApiDocsClient } from "../src/google/docs-client.js";
import { GoogleDocsNoteSink } from "../src/google/docs-sink.js";
import type { TokenProvider } from "../src/auth/token-provider.js";
import type { Section } from "../src/note/markers.js";
import { FakeDocs } from "./fixtures/fake-docs.js";

const okTokenProvider: TokenProvider = { getAccessToken: async () => ({ ok: true, token: "t" }) };

function sinkOn(fake: FakeDocs, options: Partial<ConstructorParameters<typeof GoogleDocsNoteSink>[0]> = {}): GoogleDocsNoteSink {
  return new GoogleDocsNoteSink({
    documentId: "d1",
    tabId: "owned",
    api: new GoogleApiDocsClient(okTokenProvider, fake.resource() as never),
    timeZone: "America/New_York",
    ...options,
  });
}

async function readSections(sink: GoogleDocsNoteSink): Promise<readonly Section[]> {
  const read = await sink.read();
  if (!read.ok) throw new Error(read.error.message);
  return read.value.sections;
}

/**
 * write → read → write, twice: each write lands on an empty tab, so the document the second
 * and third writes build from read-back sections must equal the one the first built from the
 * agent's own, and the read-back must not drift between rounds.
 */
async function expectStableRoundTrip(sections: readonly Section[]): Promise<{ fake: FakeDocs; read: readonly Section[] }> {
  const first = new FakeDocs();
  expect(await sinkOn(first).write(sections, first.revisionId)).toMatchObject({ status: "written" });
  const read1 = await readSections(sinkOn(first));

  const second = new FakeDocs();
  expect(await sinkOn(second).write(read1, second.revisionId)).toMatchObject({ status: "written" });
  expect(second.document().tabs).toEqual(first.document().tabs);
  const read2 = await readSections(sinkOn(second));
  expect(read2).toEqual(read1);

  const third = new FakeDocs();
  expect(await sinkOn(third).write(read2, third.revisionId)).toMatchObject({ status: "written" });
  expect(third.document().tabs).toEqual(first.document().tabs);

  // And a pass that hands back what it read changes nothing.
  expect(await sinkOn(first).write(read1, first.revisionId)).toEqual({ status: "unchanged", revision: first.revisionId });
  return { fake: first, read: read1 };
}

describe("Google Docs round trip through the API's own document shape", () => {
  test("a table: cells filled in a second batch, header bold, read back as a Markdown table", async () => {
    const { fake, read } = await expectStableRoundTrip([
      { heading: "Owners", markdown: "Who does what:\n\n| Owner | Task |\n|---|---|\n| **Mike** | Send the deck |\n| Priya | Not discussed |\n\nAfter the table." },
    ]);
    expect(fake.batches).toHaveLength(2);
    expect(fake.tables()).toEqual([[["Owner", "Task"], ["Mike", "Send the deck"], ["Priya", "Not discussed"]]]);
    expect(read).toEqual([{
      heading: "Owners",
      markdown: "Who does what:\n\n| Owner | Task |\n| --- | --- |\n| **Mike** | Send the deck |\n| Priya | Not discussed |\n\nAfter the table.",
    }]);
  });

  test("column widths: fitted to the content and the page, absent from the read, and no churn on rewrite", async () => {
    const markdown = "| Vendor | Price | Notes |\n| --- | --- | --- |\n| Acme | $1,200 | Cheapest, but could not commit to the Q3 delivery window |\n\n> [!warning] Risk\n> Delivery may slip.";
    const { fake } = await expectStableRoundTrip([{ heading: "Vendors", markdown }]);
    const [widths, callout] = fake.columnWidths() as [number[], (number | undefined)[]];
    expect(callout).toEqual([undefined]);
    expect(widths.reduce((total, width) => total + width, 0)).toBeCloseTo(468, 0);
    expect(widths[2]).toBeGreaterThan(widths[0]! + widths[1]!);
  });

  test("column widths: a pageless doc is fitted to the default text width, a custom page to its own", async () => {
    const sections = [{ heading: "T", markdown: "| A | B |\n| --- | --- |\n| 1 | 2 |" }];
    const total = (fake: FakeDocs) => fake.columnWidths()[0]!.reduce((sum: number, width) => sum + width!, 0);

    const pageless = new FakeDocs();
    pageless.documentStyle = { ...pageless.documentStyle, documentFormat: { documentMode: "PAGELESS" } };
    expect(await sinkOn(pageless).write(sections, pageless.revisionId)).toMatchObject({ status: "written" });
    expect(total(pageless)).toBeCloseTo(468, 0);

    const a4 = new FakeDocs();
    a4.documentStyle = {
      ...a4.documentStyle,
      pageSize: { width: { magnitude: 595, unit: "PT" } },
      marginLeft: { magnitude: 36, unit: "PT" },
      marginRight: { magnitude: 36, unit: "PT" },
    };
    expect(await sinkOn(a4).write(sections, a4.revisionId)).toMatchObject({ status: "written" });
    expect(total(a4)).toBeCloseTo(523, 0);
  });

  test("highlight: read back as ==text==, beside other styling", async () => {
    const { read, fake } = await expectStableRoundTrip([{ heading: "Notes", markdown: "Ship on ==**Friday**== unless *legal* objects." }]);
    expect(fake.batches).toHaveLength(1);
    // Markers nest in a fixed order on read-back; the result renders the same.
    expect(read[0]!.markdown).toBe("Ship on **==Friday==** unless *legal* objects.");
  });

  test("a callout: a shaded one-cell table, read back as the callout type it was", async () => {
    const { fake, read } = await expectStableRoundTrip([
      { heading: "Risks", markdown: "> [!warning] Vendor risk\n> The vendor may slip.\n> * Ask for dates\n> * Find a backup" },
    ]);
    const cell = fake.document().tabs![0]!.documentTab!.body!.content!.find((element) => element.table)!.table!.tableRows![0]!.tableCells![0]!;
    expect(cell.tableCellStyle?.backgroundColor?.color?.rgbColor).toEqual({ red: 0.996, green: 0.969, blue: 0.878 });
    expect(read[0]!.markdown).toBe("> [!warning]\n> **Vendor risk**\n>\n> The vendor may slip.\n>\n> * Ask for dates\n> * Find a backup");
  });

  test("a one-cell table without a callout fill stays a table", async () => {
    const { read } = await expectStableRoundTrip([{ heading: "Notes", markdown: "| Decision |\n|---|" }]);
    expect(read[0]!.markdown).toBe("| Decision |\n| --- |");
  });

  test("date chips: in the body, in a checklist and in a table cell, read back as @date(...)", async () => {
    const { fake, read } = await expectStableRoundTrip([
      {
        heading: "Next steps",
        markdown: "Next meeting @date(2026-12-09).\n\n* [ ] **Priya** sends the quote by @date(2026-12-04)\n* [x] Room booked @date(2026-12-02)\n\n| Item | Due |\n|---|---|\n| Deck | @date(2026-12-07) |",
      },
    ]);
    const dates = fake.document().tabs![0]!.documentTab!.body!.content!
      .flatMap((element) => element.paragraph?.elements ?? [])
      .flatMap((element) => (element.dateElement ? [element.dateElement.dateElementProperties!] : []));
    expect(dates).toContainEqual({ timestamp: "2026-12-09T00:00:00Z", displayText: "Dec 9, 2026" });
    expect(read[0]!.markdown).toBe(
      "Next meeting @date(2026-12-09).\n\n* [ ] **Priya** sends the quote by @date(2026-12-04)\n* [x] Room booked @date(2026-12-02)\n\n| Item | Due |\n| --- | --- |\n| Deck | @date(2026-12-07) |",
    );
  });

  test("a table in the same tab as nested bullets, numbered steps, chips, a callout and highlight", async () => {
    const { fake, read } = await expectStableRoundTrip([
      { heading: "Summary", markdown: "> [!summary]\n> We ship on ==Friday==.\n\n* Pricing\n    * Tier A by @date(2026-12-04)\n    * Tier B\n* Legal" },
      {
        heading: "Plan",
        markdown: "### Steps\n\n1. Draft\n2. Review\n\n| Option | Cost | Owner |\n|---|---|---|\n| A | ==$10k== | Mike |\n| B | Unknown | TBD |\n\n* [ ] Confirm vendor by @date(2026-12-10)\n\n> [!question] Who signs?\n> Not settled.",
      },
    ]);
    expect(fake.tables()).toHaveLength(3);
    expect(read).toHaveLength(2);
    expect(read[1]!.markdown).toContain("| A | ==$10k== | Mike |");
    expect(read[1]!.markdown).toContain("> [!question]\n> **Who signs?**");
    expect(read[0]!.markdown).toContain("    * Tier A by @date(2026-12-04)");
  });

  test("begin and finish rewrite the status lines over tables, callouts and chips without losing them", async () => {
    const fake = new FakeDocs();
    let now = new Date("2026-12-01T15:00:00Z");
    const sink = sinkOn(fake, { now: () => now, startedAt: now, locale: "en-US" });
    await sink.begin();
    const sections = [{ heading: "Plan", markdown: "| Option | Owner |\n|---|---|\n| A | Mike |\n\n> [!tip]\n> Book early.\n\n* [ ] Send by @date(2026-12-04)" }];
    expect(await sink.write(sections, fake.revisionId)).toMatchObject({ status: "written" });
    const before = await readSections(sink);
    now = new Date("2026-12-01T16:00:00Z");
    await sink.finish("complete");
    expect(await readSections(sink)).toEqual(before);
    expect(fake.tables()).toEqual([[["Option", "Owner"], ["A", "Mike"]], [["Book early."]]]);
  });

  test("a second batch that fails once is tried again before the write reports anything", async () => {
    const fake = new FakeDocs();
    const sections = [{ heading: "Owners", markdown: "| Owner | Task |\n|---|---|\n| Mike | Deck |" }];
    fake.failBatch = (_requests, batchNumber) => (batchNumber === 1 ? 503 : undefined);
    expect(await sinkOn(fake).write(sections, fake.revisionId)).toMatchObject({ status: "written" });
    expect(fake.tables()).toEqual([[["Owner", "Task"], ["Mike", "Deck"]]]);
  });

  test("tables left empty by a write are never read back as the notes, and finish() fills them", async () => {
    const fake = new FakeDocs();
    const sections = [{ heading: "Owners", markdown: "| Owner | Task |\n| --- | --- |\n| Mike | Deck |" }];
    const sink = sinkOn(fake);
    await sink.begin();
    const before = fake.batches.length;
    fake.failBatch = (_requests, batchNumber) => (batchNumber > before ? 503 : undefined);
    expect(await sink.write(sections, fake.revisionId)).toEqual({ status: "busy" });
    expect(fake.tables()).toEqual([[["", ""], ["", ""]]]);
    fake.failBatch = undefined;
    // The agent is told the sections it reads are authoritative, so blanks here would stay blank.
    expect(await readSections(sink)).toEqual(sections);
    await sink.finish("complete");
    expect(fake.tables()).toEqual([[["Owner", "Task"], ["Mike", "Deck"]]]);
    expect(await readSections(sink)).toEqual(sections);
  });

  test("a second batch Docs rejects outright is reported as an error, not retried as stale", async () => {
    const fake = new FakeDocs();
    fake.failBatch = (_requests, batchNumber) => (batchNumber === 1 ? 400 : undefined);
    const result = await sinkOn(fake).write([{ heading: "Owners", markdown: "| A |\n|---|\n| 1 |" }], fake.revisionId);
    expect(result).toMatchObject({ status: "error", error: { code: "invalid-content" } });
  });

  test("an index the document cannot place fails the whole batch and changes nothing", async () => {
    const fake = new FakeDocs();
    const api = new GoogleApiDocsClient(okTokenProvider, fake.resource() as never);
    const result = await api.batchUpdate("d1", [{ insertText: { location: { tabId: "owned", index: 1 }, text: "a\n" } }, { insertText: { location: { tabId: "owned", index: 99 }, text: "x" } }]);
    expect(result).toMatchObject({ ok: false, error: { httpStatus: 400 } });
    expect(fake.document().tabs![0]!.documentTab!.body!.content).toHaveLength(2);
  });
});
