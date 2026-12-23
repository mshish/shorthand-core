/**
 * Waits between attempts to rename over a file something else is holding. Shared by the note
 * writer and the transcript sidecar: both replace a file an editor may have open.
 */
export const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;

/** Whether a rename failed because the target was briefly held, rather than for good. */
export function isRenameContention(error: unknown): boolean {
  return ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
}
