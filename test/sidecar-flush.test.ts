import { afterEach, describe, expect, jest, test } from "bun:test";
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
