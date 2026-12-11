import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNoteCraftSink, resolveNoteCraftTarget } from "../src/notecraft/capture-sink.js";
import { resolveNoteCraftTranscriptMirror, TRANSCRIPT_PAGE_TITLE } from "../src/notecraft/transcript-mirror.js";
import { parsePage } from "../src/notecraft/page-markdown.js";
import { FakeNoteCraft } from "./fixtures/fake-notecraft.js";

async function withCaptures<T>(run: (capturesDirectory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "notecraft-captures-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const NOTE = "/meetings/2026-12-11 Standup.md";

describe("resolveNoteCraftSink", () => {
  test("makes the Shorthand notebook and Meetings section the first time, then a page named for the note", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      api.seedForeign();
      const resolved = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!resolved.ok) throw new Error(resolved.message);
      const listing = await api.tree();
      if (!listing.ok) throw new Error("tree");
      expect(listing.value).toContain("Shorthand  [notebook]");
      expect(listing.value).toContain("  Meetings  [section]");
      expect(listing.value).toContain("    2026-12-11 Standup  [page, md]");
      expect(api.titleOf(resolved.target.pagePath)).toBe("2026-12-11 Standup");
    }));

  test("finds an existing Meetings section by title instead of making another", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const notebook = api.addNotebook("Shorthand");
      const section = api.addNode(notebook, "section", "Meetings");
      const resolved = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.target.pagePath.startsWith(`${section}/`)).toBe(true);
      expect(api.calls.filter((call) => call.startsWith("notebook.create"))).toEqual([]);
    }));

  test("a second resolve for the same note reuses its page", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const first = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      const second = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!first.ok || !second.ok) throw new Error("resolve");
      expect(second.target.pagePath).toBe(first.target.pagePath);
      expect(api.calls.filter((call) => call.startsWith("node.create page"))).toHaveLength(1);
    }));

  test("a page deleted in NoteCraft is made again", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const first = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!first.ok) throw new Error("resolve");
      api.remove(first.target.pagePath);
      const second = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!second.ok) throw new Error(second.message);
      expect(second.target.pagePath).not.toBe(first.target.pagePath);
      expect((await api.loadPage(second.target.pagePath)).ok).toBe(true);
    }));

  test("a chosen section takes the page, and a missing one is reported", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const notebook = api.addNotebook("Work");
      const section = api.addNode(notebook, "section", "Calls");
      const resolved = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory, section });
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.target.pagePath.startsWith(`${section}/`)).toBe(true);
      const missing = await resolveNoteCraftTarget("/other.md", {}, { api, capturesDirectory, section: "nowhere" });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.message).toContain("no section called nowhere");
    }));

  test("a section can be named by its titles as NoteCraft shows them", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const notebook = api.addNotebook("Work");
      const group = api.addNode(notebook, "section-group", "Clients");
      const section = api.addNode(group, "section", "Acme Calls");
      const resolved = await resolveNoteCraftTarget(NOTE, {}, {
        api,
        capturesDirectory,
        section: " work / clients/acme calls ",
      });
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.target.pagePath.startsWith(`${section}/`)).toBe(true);
    }));

  test("the sink it returns writes the page it made", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const resolved = await resolveNoteCraftSink(NOTE, {}, { api, capturesDirectory });
      if (!resolved.ok) throw new Error(resolved.message);
      const read = await resolved.sink.read();
      if (!read.ok) throw new Error(read.error.message);
      await resolved.sink.write([{ heading: "Summary", markdown: "Done." }], read.value.revision);
      expect(parsePage(api.pageBody(resolved.sink.pagePath) ?? "")).toEqual([{ heading: "Summary", markdown: "Done." }]);
    }));
});

describe("resolveNoteCraftTranscriptMirror", () => {
  test("writes the transcript into a subpage of the meeting page, and remembers it", () =>
    withCaptures(async (capturesDirectory) => {
      const api = new FakeNoteCraft();
      const resolved = await resolveNoteCraftTranscriptMirror(NOTE, {}, { api, capturesDirectory, intervalMs: 5 });
      if (!resolved.ok) throw new Error(resolved.message);
      const target = await resolveNoteCraftTarget(NOTE, {}, { api, capturesDirectory });
      if (!target.ok) throw new Error("target");
      expect(resolved.mirror.pagePath.startsWith(`${target.target.pagePath}/`)).toBe(true);
      expect(api.titleOf(resolved.mirror.pagePath)).toBe(TRANSCRIPT_PAGE_TITLE);

      resolved.mirror.offer("# Transcript\n\n## Session 1\n\n> [!quote] Them\n> Hello there\n");
      await resolved.mirror.close();
      expect(parsePage(api.pageBody(resolved.mirror.pagePath) ?? "")).toEqual([{ heading: "Session 1", markdown: "**Them**\nHello there" }]);

      const state = JSON.parse(await readFile(target.target.statePath, "utf8")) as { transcriptPagePath?: string };
      expect(state.transcriptPagePath).toBe(resolved.mirror.pagePath);
      const again = await resolveNoteCraftTranscriptMirror(NOTE, {}, { api, capturesDirectory });
      if (!again.ok) throw new Error(again.message);
      expect(again.mirror.pagePath).toBe(resolved.mirror.pagePath);
      await again.mirror.close();
    }));
});
