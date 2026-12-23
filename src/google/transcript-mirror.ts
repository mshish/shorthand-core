import { transcriptSections } from "../note/transcript-sections.js";
import { resolveCaptureTarget, writeCaptureState, type ResolveGoogleSinkOptions } from "./capture-sink.js";
import type { DocsApiError, GoogleDocsApi } from "./docs-client.js";
import { renderSections, type RenderedSections } from "./renderer.js";
import { buildWriteRequests } from "./requests.js";
import { findTab, writeTab } from "./tab-writer.js";

/**
 * Mirrors a capture's transcript sidecar into its own Google Docs tab, for hosts that
 * keep a transcript alongside the notes (the Shorthand app's Meeting mode "save
 * transcripts" setting). The sidecar file stays the source of truth; the tab is a
 * read-only copy. Each push rewrites it from the first paragraph that changed, or whole
 * when the tab is not as the last push left it.
 *
 * Where the tab goes follows the notes: with a shared document (a tab per meeting) it is
 * a child tab named "Transcript" under that meeting's tab, and with a meeting's own
 * document (`--google-document`) it is a top-level "Transcript" tab beside the notes.
 * Its id is kept in the same `captures/<id>.json` state as the notes tab, so a resumed
 * capture keeps writing the same tab.
 */

export { transcriptSections };

export const TRANSCRIPT_TAB_TITLE = "Transcript";

export type ResolveGoogleTranscriptMirrorOptions = ResolveGoogleSinkOptions & Readonly<{
  /** How long to wait after a change before pushing it. Default 10s. */
  intervalMs?: number;
  /** Told about a failed push. The next change, or close(), tries again. */
  onError?: (message: string) => void;
}>;

export type ResolveGoogleTranscriptMirrorResult =
  | Readonly<{ ok: true; mirror: GoogleTranscriptMirror }>
  | Readonly<{ ok: false; message: string }>;

export async function resolveGoogleTranscriptMirror(
  notePath: string,
  environment: NodeJS.ProcessEnv,
  options: ResolveGoogleTranscriptMirrorOptions = {},
): Promise<ResolveGoogleTranscriptMirrorResult> {
  const resolved = await resolveCaptureTarget(notePath, environment, options);
  if (!resolved.ok) return resolved;
  const { documentId, tabId: notesTabId, ownDocument, api, statePath, state } = resolved.target;

  const read = await api.getDocument(documentId);
  if (!read.ok) return { ok: false, message: `Could not open the Google Doc for the transcript: ${read.error.message}` };

  let transcriptTabId = state.transcriptTabId;
  if (transcriptTabId !== undefined && findTab(read.value.tabs, transcriptTabId) === undefined) {
    // Deleted from inside the doc; mint a new one rather than failing every push.
    transcriptTabId = undefined;
  }
  if (transcriptTabId === undefined) {
    const minted = await api.addDocumentTab(
      documentId,
      TRANSCRIPT_TAB_TITLE,
      ownDocument ? {} : { parentTabId: notesTabId },
    );
    if (!minted.ok) return { ok: false, message: `Could not create the transcript tab: ${minted.error.message}` };
    transcriptTabId = minted.value.tabId;
    await writeCaptureState(statePath, { ...state, transcriptTabId });
  }

  return {
    ok: true,
    mirror: new GoogleTranscriptMirror({
      api,
      documentId,
      tabId: transcriptTabId,
      intervalMs: options.intervalMs ?? DEFAULT_INTERVAL_MS,
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    }),
  };
}

const DEFAULT_INTERVAL_MS = 10_000;

type MirrorOptions = Readonly<{
  api: GoogleDocsApi;
  documentId: string;
  tabId: string;
  intervalMs: number;
  onError?: (message: string) => void;
}>;

export class GoogleTranscriptMirror {
  readonly #options: MirrorOptions;
  #latest: string | undefined;
  #pushed: string | undefined;
  /** What the last push left in the tab. */
  #inTab: RenderedSections | undefined;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: MirrorOptions) {
    this.#options = options;
  }

  get tabId(): string {
    return this.#options.tabId;
  }

  /** The sidecar's full text after a write. Pushed at most once per interval. */
  offer(sidecarContent: string): void {
    if (this.#closed) return;
    this.#latest = sidecarContent;
    if (this.#timer !== null || this.#latest === this.#pushed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#chain = this.#chain.then(() => this.#push());
    }, this.#options.intervalMs);
  }

  /** Pushes whatever is still unsent, then stops taking offers. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#chain = this.#chain.then(() => this.#push());
    await this.#chain;
  }

  async #push(): Promise<void> {
    const content = this.#latest;
    if (content === undefined || content === this.#pushed) return;
    const { api, documentId, tabId } = this.#options;
    const read = await api.getDocument(documentId);
    if (!read.ok) return this.#fail(read.error);
    const tab = findTab(read.value.tabs, tabId);
    if (tab === undefined) {
      this.#options.onError?.(`The transcript tab is no longer in Google Doc ${documentId}.`);
      return;
    }
    // No revision: this tab is Shorthand's alone and is rewritten whole, so a
    // concurrent edit elsewhere in the doc (the notes tab, say) is no conflict.
    const rendered = renderSections(transcriptSections(content));
    // The body is the pushed text between Docs' index 1 and the tab's own last newline. Any
    // other length means someone typed in the tab, and offsets into it can't be trusted.
    const from = this.#inTab !== undefined && tab.bodyEndIndex === this.#inTab.text.length + 2
      ? firstChangedParagraph(this.#inTab, rendered)
      : 0;
    this.#inTab = undefined;
    if (from === 0) {
      const written = await writeTab({ api, documentId, tabId, bodyEndIndex: tab.bodyEndIndex, rendered });
      if (!written.ok) return this.#fail(written.error);
    } else {
      const requests = buildWriteRequests({
        tabId,
        bodyEndIndex: tab.bodyEndIndex,
        startIndex: 1 + from,
        text: rendered.text.slice(from),
        spans: rendered.spans.filter((span) => span.start >= from).map((span) => ({ ...span, start: span.start - from, end: span.end - from })),
      });
      const written = requests.length === 0 ? undefined : await api.batchUpdate(documentId, requests);
      if (written?.ok === false) return this.#fail(written.error);
    }
    this.#inTab = rendered;
    this.#pushed = content;
  }

  #fail(error: DocsApiError): void {
    this.#options.onError?.(`Could not update the transcript tab: ${error.message}`);
    // Try again on the next interval rather than waiting for the next change, which may
    // never come once the meeting has gone quiet.
    if (!this.#closed && this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#chain = this.#chain.then(() => this.#push());
      }, error.retryAfterMs ?? this.#options.intervalMs);
    }
  }
}

/**
 * The offset of the first paragraph that differs, or 0 when the whole tab has to be written.
 * A transcript grows at its end, so rewriting all of it on every push makes a meeting's
 * traffic grow with the square of its length. Lists, dates and tables take up a different
 * number of indexes in the doc than in the text, so a transcript with any is written whole.
 */
function firstChangedParagraph(before: RenderedSections, after: RenderedSections): number {
  for (const { spans, dates, tables } of [before, after]) {
    if (dates.length > 0 || tables.length > 0 || spans.some((span) => span.style.kind === "list")) return 0;
  }
  const limit = Math.min(before.text.length, after.text.length);
  let same = 0;
  while (same < limit && before.text.charCodeAt(same) === after.text.charCodeAt(same)) same += 1;
  const from = same === 0 ? 0 : after.text.lastIndexOf("\n", same - 1) + 1;
  const stylesUpTo = ({ spans }: RenderedSections) => JSON.stringify(spans.filter((span) => span.start < from));
  if (stylesUpTo(before) !== stylesUpTo(after)) return 0;
  return after.spans.some((span) => span.start < from && span.end > from) ? 0 : from;
}
