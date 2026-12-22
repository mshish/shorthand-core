/**
 * The NoteCraft sink and what it needs to reach NoteCraft, behind its own subpath like the
 * Markdown and Google Docs sinks, so nothing else in core loads it.
 */

export { NoteCraftNoteSink } from "./notecraft/page-sink.js";
export type { NoteCraftNoteSinkOptions } from "./notecraft/page-sink.js";

export { NoteCraftCommandApi, NOTECRAFT_MARKDOWN_FORMAT, parseNoteCraftTree } from "./notecraft/api.js";
export type { NoteCraftApi, NoteCraftNodeKind, NoteCraftPage, NoteCraftTreeNode } from "./notecraft/api.js";

export { NoteCraftMcpClient, NOTECRAFT_MCP_PROTOCOL, noteCraftExecutable } from "./notecraft/mcp-client.js";
export type {
  NoteCraftCommandRunner,
  NoteCraftError,
  NoteCraftErrorKind,
  NoteCraftMcpClientOptions,
  NoteCraftResult,
} from "./notecraft/mcp-client.js";

export { parsePage as parseNoteCraftPage, renderPage as renderNoteCraftPage } from "./notecraft/page-markdown.js";

export {
  DEFAULT_NOTEBOOK_TITLE,
  DEFAULT_SECTION_TITLE,
  openNoteCraft,
  resolveNoteCraftSink,
} from "./notecraft/capture-sink.js";
export type { OpenNoteCraftOptions, ResolveNoteCraftSinkOptions, ResolveNoteCraftSinkResult } from "./notecraft/capture-sink.js";

export {
  NoteCraftTranscriptMirror,
  resolveNoteCraftTranscriptMirror,
  TRANSCRIPT_PAGE_TITLE,
} from "./notecraft/transcript-mirror.js";
export type {
  ResolveNoteCraftTranscriptMirrorOptions,
  ResolveNoteCraftTranscriptMirrorResult,
} from "./notecraft/transcript-mirror.js";
