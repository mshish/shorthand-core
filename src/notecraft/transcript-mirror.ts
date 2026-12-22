import { transcriptSections } from "../note/transcript-sections.js";
import type { NoteCraftApi } from "./api.js";
import { resolveNoteCraftTarget, writeNoteCraftCaptureState, type ResolveNoteCraftSinkOptions } from "./capture-sink.js";
import type { NoteCraftError } from "./mcp-client.js";
import { renderPage } from "./page-markdown.js";

/**
 * Mirrors a capture's transcript sidecar into a "Transcript" subpage of the meeting's notes
 * page, for hosts that keep a transcript beside the notes (the Shorthand app's "save
 * transcripts" setting). The sidecar file stays the source of truth; the page is a copy,
 * rewritten whole on each push. Its path is kept in the same state file as the notes page,
 * so a resumed capture keeps writing the same subpage.
 */

export const TRANSCRIPT_PAGE_TITLE = "Transcript";

export type ResolveNoteCraftTranscriptMirrorOptions = ResolveNoteCraftSinkOptions & Readonly<{
  /** How long to wait after a change before pushing it. Default 10s. */
  intervalMs?: number;
  /** Told about a failed push. The next change, or close(), tries again. */
  onError?: (message: string) => void;
}>;

export type ResolveNoteCraftTranscriptMirrorResult =
  | Readonly<{ ok: true; mirror: NoteCraftTranscriptMirror }>
  | Readonly<{ ok: false; message: string }>;

export async function resolveNoteCraftTranscriptMirror(
  notePath: string,
  environment: NodeJS.ProcessEnv,
  options: ResolveNoteCraftTranscriptMirrorOptions,
): Promise<ResolveNoteCraftTranscriptMirrorResult> {
  const resolved = await resolveNoteCraftTarget(notePath, environment, options);
  if (!resolved.ok) return resolved;
  const { pagePath, statePath, state } = resolved.target;
  const { api } = options;

  let transcriptPagePath = state.transcriptPagePath;
  // Deleted in NoteCraft; make a new one rather than failing every push.
  if (transcriptPagePath !== undefined && !(await api.loadPage(transcriptPagePath)).ok) transcriptPagePath = undefined;
  if (transcriptPagePath === undefined) {
    const made = await api.createNode(pagePath, "page", TRANSCRIPT_PAGE_TITLE);
    if (!made.ok) return { ok: false, message: `Could not make the transcript page in NoteCraft: ${made.error.message}` };
    transcriptPagePath = made.value;
    await writeNoteCraftCaptureState(statePath, { ...state, transcriptPagePath });
  }

  return {
    ok: true,
    mirror: new NoteCraftTranscriptMirror({
      api,
      pagePath: transcriptPagePath,
      intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    }),
  };
}

const DEFAULT_INTERVAL_MS = 10_000;

type MirrorOptions = Readonly<{
  api: NoteCraftApi;
  pagePath: string;
  intervalMs: number;
  onError?: (message: string) => void;
}>;

export class NoteCraftTranscriptMirror {
  readonly #options: MirrorOptions;
  #latest: string | undefined;
  #pushed: string | undefined;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: MirrorOptions) {
    this.#options = options;
  }

  get pagePath(): string {
    return this.#options.pagePath;
  }

  /** The sidecar's full text after a write. Pushed at most once per interval. */
  offer(sidecarContent: string): void {
    if (this.#closed) return;
    this.#latest = sidecarContent;
    if (this.#timer !== null || this.#latest === this.#pushed) return;
    this.#schedule(this.#options.intervalMs);
  }

  /** Pushes whatever is still unsent, then stops taking offers. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#chain = this.#chain.then(() => this.#push());
    await this.#chain;
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#chain = this.#chain.then(() => this.#push());
    }, delayMs);
  }

  async #push(): Promise<void> {
    const content = this.#latest;
    if (content === undefined || content === this.#pushed) return;
    // No expected body: this page is Shorthand's alone and is rewritten whole.
    const saved = await this.#options.api.savePage(this.#options.pagePath, renderPage(transcriptSections(content)));
    if (!saved.ok) return this.#fail(saved.error);
    this.#pushed = content;
  }

  #fail(error: NoteCraftError): void {
    this.#options.onError?.(`Could not update the transcript page: ${error.message}`);
    // Try again on the next interval rather than waiting for a change that may never come
    // once the meeting has gone quiet.
    if (!this.#closed && this.#timer === null) this.#schedule(this.#options.intervalMs);
  }
}
