import { afterEach, describe, expect, jest, test } from "bun:test";
import { access, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SidecarWriter, type SidecarStore } from "../src/note/sidecar.js";
import { TranscriptStore } from "../src/stream/transcript.js";

/** A store in memory whose writes finish when the test says so. */
function heldStore() {
  const waiting: Array<() => void> = [];
  const written: string[] = [];
  let held = false;
  const store: SidecarStore = {
    describe: "memory",
    async process(transform) {
      const result = transform(written.at(-1));
      if (held) await new Promise<void>((resolve) => waiting.push(resolve));
      written.push(result.content);
      return result.value;
    },
  };
  return { store, written, waiting, hold: () => { held = true; }, release: () => { held = false; for (const go of waiting.splice(0)) go(); } };
}

function meeting(writer: SidecarWriter) {
  const transcript = new TranscriptStore();
  let committed = "";
  let elapsed = 0;
  writer.apply(transcript.ingest(0, { t: "begin", session: 1, streaming: true, session_elapsed_ms: 0 })!);
  return (text: string) => {
    committed += text;
    elapsed += 100;
    writer.apply(transcript.ingest(0, { t: "partial", session: 1, speaker: "me", committed, tentative: "", session_elapsed_ms: elapsed })!);
  };
}

const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };

afterEach(() => { jest.useRealTimers(); });

describe("SidecarWriter write rate", () => {
  test("a disk slower than the interval gets one write at a time, then everything it missed", async () => {
    jest.useFakeTimers();
    const disk = heldStore();
    const writer = new SidecarWriter("memory", { store: disk.store, flushIntervalMs: 250 });
    const say = meeting(writer);
    disk.hold();
    for (let word = 0; word < 40; word += 1) {
      say(`word${word} `);
      jest.advanceTimersByTime(250);
      await settle();
    }
    expect(disk.waiting).toHaveLength(1);
    disk.release();
    await settle();
    jest.advanceTimersByTime(250);
    await settle();
    expect(disk.written).toHaveLength(2);
    expect(disk.written.at(-1)).toContain("word39");
  });

  test("writes a long transcript less often, never more than five seconds behind", async () => {
    jest.useFakeTimers();
    const disk = heldStore();
    const writer = new SidecarWriter("memory", { store: disk.store, flushIntervalMs: 250 });
    const say = meeting(writer);
    const waitForWrite = async (): Promise<number> => {
      const before = disk.written.length;
      for (let waited = 50; waited <= 20_000; waited += 50) {
        jest.advanceTimersByTime(50);
        await settle();
        if (disk.written.length > before) return waited;
      }
      throw new Error("never written");
    };
    say("short ");
    expect(await waitForWrite()).toBe(250);
    say("x".repeat(300 * 1_024));
    expect(await waitForWrite()).toBe(250);
    say("more ");
    expect(await waitForWrite()).toBe(1_250);
    say("y".repeat(3_000 * 1_024));
    await waitForWrite();
    say("still here");
    expect(await waitForWrite()).toBe(5_000);
    expect(disk.written.at(-1)).toContain("still here");
    say(" at the end");
    await writer.close();
    expect(disk.written.at(-1)).toContain("at the end");
  });
});

describe("SidecarWriter.discard", () => {
  async function written(fileSystem: { unlink?: typeof unlink } = {}) {
    const directory = await mkdtemp(join(tmpdir(), ".sidecar-discard-test-"));
    const path = join(directory, "transcript.md");
    const writer = new SidecarWriter(path, { fileSystem });
    meeting(writer)("Something said.");
    await writer.close();
    return { writer, path, cleanUp: () => rm(directory, { recursive: true, force: true }) };
  }
  const exists = (path: string) => access(path).then(() => true, () => false);

  test("deletes the file, waiting out a scanner or editor that briefly holds it", async () => {
    let refusals = 2;
    const { writer, path, cleanUp } = await written({
      unlink: (async (target: string) => {
        if (target === path && refusals-- > 0) throw Object.assign(new Error("held"), { code: "EBUSY" });
        await unlink(target);
      }) as typeof unlink,
    });
    await writer.discard();
    expect(await exists(path)).toBe(false);
    await cleanUp();
  });

  test("leaves a file that someone edited after the capture", async () => {
    const { writer, path, cleanUp } = await written();
    await writeFile(path, "their edit");
    await expect(writer.discard()).rejects.toThrow("changed outside Shorthand");
    expect(await readFile(path, "utf8")).toBe("their edit");
    await cleanUp();
  });

  test("does nothing before the first write, and says so when the store cannot delete", async () => {
    const disk = heldStore();
    const writer = new SidecarWriter("memory", { store: disk.store });
    await writer.discard();
    expect(disk.written).toEqual([]);
    meeting(writer)("Something said.");
    await writer.close();
    await expect(writer.discard()).rejects.toThrow("cannot delete");
  });
});
