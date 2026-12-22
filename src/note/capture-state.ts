import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * What every remote sink (Google Docs, NoteCraft) remembers per capture so a resumed capture,
 * or the app's Continue shortcut, finds the tab or page it made for a note: a small JSON file
 * in the captures directory, named for a hash of the note's path. Each sink keeps its own
 * prefix and its own fields; the naming and the file handling are shared here.
 */

/**
 * The hash a note's capture state is named by. NTFS is case-insensitive but case-preserving,
 * so two invocations of the same note differing only by path case must reach the same id on
 * Windows, otherwise a crash-resume with a differently-cased path would silently mint a second
 * tab or page. Other platforms are case-sensitive; lowercasing there would wrongly collide two
 * different files.
 */
export function captureIdFor(notePath: string): string {
  const resolved = resolve(notePath);
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return createHash("sha256").update(normalized).digest("hex");
}

/** Writes the state as pretty JSON, making the captures directory when it is missing. */
export async function writeCaptureStateFile(statePath: string, state: unknown): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * The saved state, parsed but not checked: each sink checks the fields it needs. A missing or
 * unparseable file is a cache miss, not a failure (this is a disposable cache, not
 * authoritative data), so this resolves to `undefined` rather than throwing.
 */
export async function readCaptureStateFile(statePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
