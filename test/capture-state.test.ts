import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { captureIdFor, readCaptureStateFile, writeCaptureStateFile } from "../src/note/capture-state.js";

describe("capture state", () => {
  test("the id is the sha256 of the resolved note path, as before it was shared", () => {
    const path = "/meetings/2026-12-22 Standup.md";
    const expected = createHash("sha256")
      .update(process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path))
      .digest("hex");
    expect(captureIdFor(path)).toBe(expected);
  });

  test("writes and reads back, and a missing or broken file is a miss", async () => {
    const directory = await mkdtemp(join(tmpdir(), "capture-state-"));
    try {
      const path = join(directory, "nested", "state.json");
      expect(await readCaptureStateFile(path)).toBeUndefined();
      await writeCaptureStateFile(path, { tabId: "t.1" });
      expect(await readCaptureStateFile(path)).toEqual({ tabId: "t.1" });
      await writeFile(path, "not json", "utf8");
      expect(await readCaptureStateFile(path)).toBeUndefined();
      await writeFile(path, "[1]", "utf8");
      expect(await readCaptureStateFile(path)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
