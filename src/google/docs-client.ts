// Imported from the per-API `@googleapis/docs` package, not the `googleapis` metapackage:
// `googleapis`'s root entry eagerly requires all ~330 generated API clients (Drive, Sheets,
// Compute, ...) to build the `google.<api>()` shortcut object, so loading it just to reach
// Docs costs several real seconds even on a fast machine — see the googleapis README's own
// "reduce startup times" section, which names this exact package as the fix. That load
// happens on the failure path too (a missing/invalid credentials file is still `--sink
// google`), so it was eating most of the 10s budget the CLI integration tests give a
// spawned process before the sink resolves anything, leaving near-zero margin for normal
// machine load.
import { docs, type docs_v1 } from "@googleapis/docs";
import { OAuth2Client } from "google-auth-library";
import type { TokenProvider } from "../auth/token-provider.js";

export type DocsApiError = Readonly<{ httpStatus: number; retryAfterMs?: number; message: string; cause?: unknown }>;
export type DocsApiResult<T> = { ok: true; value: T } | { ok: false; error: DocsApiError };

export type DocsListKind = "numbered" | "checkbox";
export type DocsParagraph = Readonly<{
  text: string;
  headingLevel?: 1 | 2 | 3;
  bullet: boolean;
  /** List nesting depth; absent for depth zero and for paragraphs outside a list. */
  nestingLevel?: number;
  /** Absent for a plain bulleted list. */
  listKind?: DocsListKind;
  /** A checklist item that is struck through, which is how Docs shows a ticked box. */
  checked?: true;
  /**
   * The paragraph as inline Markdown (bold, italic, strikethrough, links), present
   * only when it differs from `text`.
   */
  markdown?: string;
}>;
export type DocsTab = Readonly<{
  tabId: string;
  /** The tab's name as shown in the doc. Optional so test fakes need not set it. */
  title?: string;
  bodyEndIndex: number;
  paragraphs: readonly DocsParagraph[];
  childTabs: readonly DocsTab[];
}>;
export type GetDocumentValue = Readonly<{ revisionId: string; tabs: readonly DocsTab[] }>;
export type BatchUpdateValue = Readonly<{ revisionId: string }>;

export interface GoogleDocsApi {
  getDocument(documentId: string): Promise<DocsApiResult<GetDocumentValue>>;
  batchUpdate(
    documentId: string,
    requests: readonly docs_v1.Schema$Request[],
    targetRevisionId?: string,
  ): Promise<DocsApiResult<BatchUpdateValue>>;
  /** `parentTabId` nests the new tab under that one; without it the tab is top-level. */
  addDocumentTab(
    documentId: string,
    title: string,
    options?: Readonly<{ parentTabId?: string }>,
  ): Promise<DocsApiResult<{ tabId: string }>>;
}

type DocsResource = Pick<docs_v1.Docs, "documents">;

export class GoogleApiDocsClient implements GoogleDocsApi {
  readonly #documents: DocsResource["documents"];

  constructor(tokenProvider: TokenProvider, docsResource?: DocsResource) {
    if (docsResource !== undefined) {
      this.#documents = docsResource.documents;
      return;
    }
    const auth = new OAuth2Client();
    auth.setCredentials({});
    // refreshHandler is google-auth-library's own public, documented seam for
    // exactly this "bring your own token supplier" case (see its README's
    // refreshHandler example). OAuth2Client.requestAsync() -> getRequestMetadataAsync()
    // calls refreshHandler() whenever there's no cached, non-expiring access_token,
    // then setCredentials()s the result — so returning an already-expired
    // expiry_date below makes isTokenExpiring() true on every subsequent call,
    // which means every request re-invokes refreshHandler and asks the
    // TokenProvider fresh, rather than caching a token this client has no way to
    // invalidate on `revoked` (that invalidation is the TokenProvider's job).
    // An earlier version of this reached the same behavior by overriding
    // getRequestMetadataAsync directly, which required a cast because that method
    // is `protected` — internal to OAuth2Client, not part of its public contract,
    // so depending on its exact name/behavior could silently break on a future
    // patch/minor bump. refreshHandler is the field the library documents for this
    // purpose, so it needs no cast and is safe to rely on across versions.
    auth.refreshHandler = async () => {
      const result = await tokenProvider.getAccessToken();
      if (!result.ok) {
        // A synthetic httpStatus so toDocsApiError's catch handler preserves the
        // TokenProvider's own not-authorized/revoked/transport distinction instead
        // of collapsing everything to httpStatus 0 -> transport. not-authorized and
        // revoked both map to 401 (readErrorFor/writeErrorFor turn that into
        // "forbidden", the correct "go re-authenticate" signal); transport stays at
        // 0, which already falls through to "transport".
        const httpStatus = result.error.code === "transport" ? 0 : 401;
        // OAuth2Client.requestAsync's own catch handler unconditionally reads
        // `res.config.data` off whatever `.response` is present (to check
        // whether the request body was a readable stream, for its retry
        // logic) — a `.response` without a `.config` object makes THAT access
        // throw, discarding this error in favor of an unrelated TypeError.
        // An empty `config` avoids that without adding retry-relevant fields.
        throw Object.assign(
          new Error(`TokenProvider: ${result.error.code}: ${result.error.message}`),
          { response: { status: httpStatus, config: {} }, cause: result.error },
        );
      }
      // expiry_date 0 is always in the past, so isTokenExpiring() is always true
      // and OAuth2Client never serves a cached access_token — see the comment
      // above auth.refreshHandler.
      return { access_token: result.token, expiry_date: 0 };
    };
    this.#documents = docs({ version: "v1", auth }).documents;
  }

  async getDocument(documentId: string): Promise<DocsApiResult<GetDocumentValue>> {
    try {
      const response = await this.#documents.get({ documentId, includeTabsContent: true });
      const revisionId = response.data.revisionId;
      // docs/CONTRACT.md §2.3 requires revision to be a non-empty string. Silently
      // defaulting to "" here would hand that empty string straight back as the
      // next expectedRevision instead of surfacing the missing-field response as
      // an error.
      if (revisionId === undefined || revisionId === null || revisionId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no revisionId", cause: response.data },
        };
      }
      const tabs = (response.data.tabs ?? []).map(toDocsTab);
      return { ok: true, value: { revisionId, tabs } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }

  async batchUpdate(
    documentId: string,
    requests: readonly docs_v1.Schema$Request[],
    targetRevisionId?: string,
  ): Promise<DocsApiResult<BatchUpdateValue>> {
    try {
      const response = await this.#documents.batchUpdate({
        documentId,
        requestBody: {
          requests: [...requests],
          ...(targetRevisionId === undefined ? {} : { writeControl: { targetRevisionId } }),
        },
      });
      const revisionId = response.data.writeControl?.requiredRevisionId;
      if (revisionId === undefined || revisionId === null || revisionId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no revisionId", cause: response.data },
        };
      }
      return { ok: true, value: { revisionId } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }

  async addDocumentTab(
    documentId: string,
    title: string,
    options: Readonly<{ parentTabId?: string }> = {},
  ): Promise<DocsApiResult<{ tabId: string }>> {
    const tabProperties = options.parentTabId === undefined ? { title } : { title, parentTabId: options.parentTabId };
    try {
      const response = await this.#documents.batchUpdate({
        documentId,
        requestBody: { requests: [{ addDocumentTab: { tabProperties } }] },
      });
      const tabId = response.data.replies?.[0]?.addDocumentTab?.tabProperties?.tabId;
      if (tabId === undefined || tabId === null || tabId.length === 0) {
        return {
          ok: false,
          error: { httpStatus: 0, message: "Docs API response carried no tabId for the new tab", cause: response.data },
        };
      }
      return { ok: true, value: { tabId } };
    } catch (error) {
      return { ok: false, error: toDocsApiError(error) };
    }
  }
}

const HEADING_LEVEL_BY_NAMED_STYLE: Record<string, 1 | 2 | 3> = {
  HEADING_1: 1,
  HEADING_2: 2,
  HEADING_3: 3,
};

function toDocsTab(tab: docs_v1.Schema$Tab): DocsTab {
  const content = tab.documentTab?.body?.content ?? [];
  const lists = tab.documentTab?.lists ?? {};
  const bodyEndIndex = content.reduce((max, element) => Math.max(max, element.endIndex ?? 0), 0);
  const paragraphs = content
    .map((element) => element.paragraph)
    .filter((paragraph): paragraph is docs_v1.Schema$Paragraph => paragraph !== undefined && paragraph !== null)
    .map((paragraph) => toDocsParagraph(paragraph, lists))
    .filter((paragraph) => paragraph.text.length > 0);
  const title = tab.tabProperties?.title;
  return {
    tabId: tab.tabProperties?.tabId ?? "",
    ...(typeof title === "string" ? { title } : {}),
    bodyEndIndex,
    paragraphs,
    childTabs: (tab.childTabs ?? []).map(toDocsTab),
  };
}

const NUMBERED_GLYPH_TYPES = new Set(["DECIMAL", "ZERO_DECIMAL", "UPPER_ALPHA", "ALPHA", "UPPER_ROMAN", "ROMAN"]);

type TextRun = Readonly<{ content: string; bold: boolean; italic: boolean; strikethrough: boolean; url?: string }>;

function toDocsParagraph(
  paragraph: docs_v1.Schema$Paragraph,
  lists: Readonly<Record<string, docs_v1.Schema$List>>,
): DocsParagraph {
  const runs = mergeRuns(
    (paragraph.elements ?? [])
      .map((element) => element.textRun)
      .filter((run): run is docs_v1.Schema$TextRun => run !== undefined && run !== null)
      .map((run): TextRun => {
        const style = run.textStyle ?? {};
        const url = style.link?.url ?? undefined;
        return {
          content: run.content ?? "",
          bold: style.bold === true,
          italic: style.italic === true,
          strikethrough: style.strikethrough === true,
          ...(url === undefined || url === null ? {} : { url }),
        };
      }),
  );
  const text = runs.map((run) => run.content).join("").replace(/\n$/, "");
  const namedStyle = paragraph.paragraphStyle?.namedStyleType;
  const headingLevel =
    namedStyle !== undefined && namedStyle !== null ? HEADING_LEVEL_BY_NAMED_STYLE[namedStyle] : undefined;
  const bullet = paragraph.bullet ?? undefined;
  const nestingLevel = bullet?.nestingLevel ?? 0;
  const listKind = bullet === undefined ? undefined : listKindOf(lists[bullet.listId ?? ""], nestingLevel);
  const visible = runs.filter((run) => run.content.replace(/\n$/, "").trim().length > 0);
  const checked = listKind === "checkbox" && visible.length > 0 && visible.every((run) => run.strikethrough);
  const markdown = runsToMarkdown(checked ? runs.map((run) => ({ ...run, strikethrough: false })) : runs)
    .replace(/\n$/, "");
  return {
    text,
    ...(headingLevel === undefined ? {} : { headingLevel }),
    bullet: bullet !== undefined,
    ...(bullet !== undefined && nestingLevel > 0 ? { nestingLevel } : {}),
    ...(listKind === undefined ? {} : { listKind }),
    ...(checked ? { checked: true as const } : {}),
    ...(markdown === text ? {} : { markdown }),
  };
}

/**
 * A list's kind, read from its glyph at that nesting level. A numbered list has a
 * numbering glyph type and a bulleted one a glyph symbol; a checklist has neither.
 */
function listKindOf(list: docs_v1.Schema$List | undefined, nestingLevel: number): DocsListKind | undefined {
  const levels = list?.listProperties?.nestingLevels;
  if (levels === undefined || levels === null || levels.length === 0) return undefined;
  const level = levels[Math.min(nestingLevel, levels.length - 1)]!;
  if (level.glyphType !== undefined && level.glyphType !== null && NUMBERED_GLYPH_TYPES.has(level.glyphType)) {
    return "numbered";
  }
  if (typeof level.glyphSymbol === "string" && level.glyphSymbol.length > 0) return undefined;
  return "checkbox";
}

function sameStyle(left: TextRun, right: TextRun): boolean {
  return left.bold === right.bold
    && left.italic === right.italic
    && left.strikethrough === right.strikethrough
    && left.url === right.url;
}

/** Docs can split one styled stretch across runs; join them so the Markdown stays clean. */
function mergeRuns(runs: readonly TextRun[]): TextRun[] {
  const merged: TextRun[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (last !== undefined && sameStyle(last, run)) merged[merged.length - 1] = { ...last, content: last.content + run.content };
    else merged.push(run);
  }
  return merged;
}

function runsToMarkdown(runs: readonly TextRun[]): string {
  return mergeRuns(runs).map((run) => {
    // Markdown markers must hug the text, so surrounding whitespace stays outside them.
    const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(run.content)!;
    const [, lead, core, trail] = match as unknown as [string, string, string, string];
    if (core.length === 0) return run.content;
    let wrapped = core;
    if (run.url !== undefined) wrapped = `[${wrapped}](${run.url})`;
    if (run.strikethrough) wrapped = `~~${wrapped}~~`;
    if (run.italic) wrapped = `*${wrapped}*`;
    if (run.bold) wrapped = `**${wrapped}**`;
    return `${lead}${wrapped}${trail}`;
  }).join("");
}

function toDocsApiError(error: unknown): DocsApiError {
  const response = (error as { response?: { status?: number; headers?: unknown } }).response;
  const status = response?.status ?? 0;
  // gaxios's GaxiosResponse extends the real fetch Response type, so `.headers`
  // is a Headers instance in production — `headers["retry-after"]` on a Headers
  // instance is always undefined; it must be read via `.get()`. A plain object
  // (as used by this repo's own fakes) is also accepted so both shapes work.
  const headers = response?.headers as { get?: (name: string) => string | null } | Record<string, string> | undefined;
  const retryAfterHeader = typeof headers?.get === "function"
    ? headers.get("retry-after")
    : (headers as Record<string, string> | undefined)?.["retry-after"];
  const retryAfterSeconds = retryAfterHeader === null || retryAfterHeader === undefined
    ? undefined
    : Number(retryAfterHeader);
  // An HTTP-date-format Retry-After value (or any other non-numeric value)
  // must not silently become NaN; docs/CONTRACT.md §4 requires the value be
  // positive when present at all.
  const retryAfterMs = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
    ? retryAfterSeconds * 1000
    : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return { httpStatus: status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), message, cause: error };
}
