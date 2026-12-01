/**
 * The Google Docs sink and its supporting reference implementations, behind
 * the same "own subpath, never imported by anything else in core" pattern
 * markdown.ts established for MarkdownNoteSink.
 */

export { GoogleDocsNoteSink, GOOGLE_DOCS_SCOPE } from "./google/docs-sink.js";
export type { GoogleDocsNoteSinkOptions, TabTitleStyle } from "./google/docs-sink.js";

export { GoogleApiDocsClient } from "./google/docs-client.js";
export type {
  DocsApiError,
  DocsApiResult,
  GoogleDocsApi,
  GetDocumentValue,
  BatchUpdateValue,
  DocsTab,
  DocsParagraph,
  DocsBlock,
  DocsTable,
  DocsTableCell,
} from "./google/docs-client.js";

export { FileTokenProvider, credentialsPath, readCredentials } from "./google/file-token-provider.js";
export type { CredentialsReadResult, FileTokenProviderOptions, GoogleCredentials } from "./google/file-token-provider.js";

export { resolveGoogleDocsSink } from "./google/capture-sink.js";
export type { ResolveGoogleSinkOptions, ResolveGoogleSinkResult } from "./google/capture-sink.js";

export {
  GoogleTranscriptMirror,
  resolveGoogleTranscriptMirror,
  transcriptSections,
  TRANSCRIPT_TAB_TITLE,
} from "./google/transcript-mirror.js";
export type {
  ResolveGoogleTranscriptMirrorOptions,
  ResolveGoogleTranscriptMirrorResult,
} from "./google/transcript-mirror.js";
