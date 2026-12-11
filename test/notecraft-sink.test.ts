import { describe, expect, test } from "bun:test";
import { describeNoteSinkConformance, type SinkHarness } from "shorthand-core/testing";
import type { Section } from "../src/note/markers.js";
import { parsePage, renderPage } from "../src/notecraft/page-markdown.js";
import { NoteCraftNoteSink } from "../src/notecraft/page-sink.js";
import { FakeNoteCraft } from "./fixtures/fake-notecraft.js";

const SECTIONS: readonly Section[] = [
  { heading: "Summary", markdown: "* Ship the **beta** on Friday\n* [ ] **Priya** sends the quote" },
  { heading: "Options", markdown: "| Option | Cost |\n| --- | --- |\n| A | Low |" },
];
const ALTERNATE: readonly Section[] = [{ heading: "Summary", markdown: "Nothing decided yet." }];

function setup(): { api: FakeNoteCraft; page: string } {
  const api = new FakeNoteCraft();
  api.seedForeign();
  const notebook = api.addNotebook("Shorthand");
  const section = api.addNode(notebook, "section", "Meetings");
  const page = api.addNode(section, "page", "Standup", { format: "cmgfm", body: "" });
  return { api, page };
}

describeNoteSinkConformance(
  { describe, test },
  "NoteCraftNoteSink",
  async (): Promise<SinkHarness> => {
    const { api, page } = setup();
    return {
      sink: new NoteCraftNoteSink({ api, pagePath: page }),
      sections: SECTIONS,
      alternateSections: ALTERNATE,
      invalidSections: [{ heading: "", markdown: "x" }],
      mutateExternally: async () => api.editExternally(page, `${api.pageBody(page) ?? ""}\nTyped in the window.\n`),
      makeBusy: async () => {
        api.setBusy(true);
        return async () => api.setBusy(false);
      },
      makeMissing: async () => api.remove(page),
      snapshot: () => Promise.resolve(api.snapshot()),
      foreignSnapshot: () => Promise.resolve(api.snapshotExcept(page)),
    };
  },
  { missing: true, forbidden: false },
);

describe("NoteCraft page Markdown", () => {
  test("sections round-trip through a page with status lines above them", () => {
    const body = renderPage(SECTIONS, ["📝 Taking notes", "Fri, Dec 11, 2026 · Started 9:00 AM"]);
    expect(body.startsWith("📝 Taking notes\n\nFri, Dec 11")).toBe(true);
    expect(parsePage(body)).toEqual(SECTIONS);
  });

  test("a heading inside a fenced code block stays in its section", () => {
    const sections: readonly Section[] = [{ heading: "Script", markdown: "```sh\n# not a heading\n## nor this\n```\nAfter." }];
    expect(parsePage(renderPage(sections))).toEqual(sections);
  });

  test("level-three headings stay inside a section, and a level-one heading starts one", () => {
    expect(parsePage("# Top\n\n### Sub\n\ntext\n\n## Next\n\nmore\n")).toEqual([
      { heading: "Top", markdown: "### Sub\n\ntext" },
      { heading: "Next", markdown: "more" },
    ]);
  });

  test("an empty section renders as its heading alone and reads back empty", () => {
    expect(parsePage(renderPage([{ heading: "Later", markdown: "" }]))).toEqual([{ heading: "Later", markdown: "" }]);
  });
});

describe("NoteCraftNoteSink", () => {
  const startedAt = new Date("2026-12-11T14:00:00Z");
  const clock = (iso: string) => () => new Date(iso);

  test("begin and finish put status lines above the notes and keep the notes", async () => {
    const { api, page } = setup();
    let now = "2026-12-11T14:00:00Z";
    const sink = new NoteCraftNoteSink({ api, pagePath: page, startedAt, now: () => new Date(now), locale: "en-US", timeZone: "America/New_York" });
    await sink.begin();
    expect(api.pageBody(page)).toContain("📝 Taking notes · Updated 9:00 AM · by [Shorthand](https://shorthand.ing)");
    const read = await sink.read();
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.sections).toEqual([]);
    expect((await sink.write(SECTIONS, read.value.revision)).status).toBe("written");
    now = "2026-12-11T14:42:00Z";
    await sink.finish("complete");
    const body = api.pageBody(page) ?? "";
    expect(body).toContain("✅ Notes complete · 9:42 AM");
    expect(body).toContain("Fri, Dec 11, 2026 · Started 9:00 AM · 42 min");
    expect(body).not.toContain("Taking notes");
    expect(parsePage(body)).toEqual(SECTIONS);
  });

  test("a write that changes nothing leaves the status line's time alone", async () => {
    const { api, page } = setup();
    let now = "2026-12-11T14:00:00Z";
    const sink = new NoteCraftNoteSink({ api, pagePath: page, startedAt, now: () => new Date(now), locale: "en-US", timeZone: "America/New_York" });
    await sink.begin();
    const first = await sink.read();
    if (!first.ok) throw new Error("read");
    await sink.write(SECTIONS, first.value.revision);
    now = "2026-12-11T14:30:00Z";
    const second = await sink.read();
    if (!second.ok) throw new Error("read");
    expect((await sink.write(SECTIONS, second.value.revision)).status).toBe("unchanged");
    expect(api.pageBody(page)).toContain("Updated 9:00 AM");
  });

  test("a save NoteCraft refuses because the page moved comes back stale", async () => {
    const { api, page } = setup();
    const sink = new NoteCraftNoteSink({ api, pagePath: page });
    const read = await sink.read();
    if (!read.ok) throw new Error("read");
    // The page moves between the sink's re-read and its save: NoteCraft's expected_body check catches it.
    const save = api.savePage.bind(api);
    api.savePage = async (path, body, expected) => {
      api.editExternally(page, "## Typed\n\nin the window\n");
      return save(path, body, expected);
    };
    expect(await sink.write(SECTIONS, read.value.revision)).toEqual({ status: "stale" });
    expect(api.pageBody(page)).toBe("## Typed\n\nin the window\n");
  });

  test("a read-only page refuses the write as forbidden", async () => {
    const { api, page } = setup();
    const sink = new NoteCraftNoteSink({ api, pagePath: page });
    const read = await sink.read();
    if (!read.ok) throw new Error("read");
    api.setReadOnly(true);
    const result = await sink.write(SECTIONS, read.value.revision);
    expect(result.status === "error" && result.error.code).toBe("forbidden");
  });

  test("an HTML page is not a target", async () => {
    const { api } = setup();
    const notebook = api.addNotebook("Old");
    const html = api.addNode(notebook, "page", "Legacy", { format: "html", body: "<p>hi</p>" });
    const read = await new NoteCraftNoteSink({ api, pagePath: html }).read();
    expect(!read.ok && read.error.code).toBe("invalid-target");
  });

  test("setTitle names the page date first and reports the name once", async () => {
    const { api, page } = setup();
    const names: string[] = [];
    const sink = new NoteCraftNoteSink({ api, pagePath: page, startedAt, timeZone: "America/New_York", onRenamed: (name) => names.push(name), now: clock("2026-12-11T14:00:00Z") });
    await sink.setTitle("  Q1 pricing review ");
    await sink.setTitle("Q1 pricing review");
    expect(api.titleOf(page)).toBe("2026-12-11 - Q1 pricing review");
    expect(names).toEqual(["2026-12-11 - Q1 pricing review"]);
  });
});
