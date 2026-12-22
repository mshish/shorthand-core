import type { NoteCraftCommandRunner, NoteCraftResult } from "./mcp-client.js";

/**
 * The few NoteCraft engine commands the sink, its resolver and the transcript mirror use,
 * each by the id and parameter names NoteCraft's docs/commands.md gives. Kept as an
 * interface so the sink is tested against an in-memory notebook rather than a NoteCraft
 * build.
 */
export type NoteCraftPage = Readonly<{
  /** `cmgfm` (Markdown) or `html`. */
  format: string;
  title: string;
  /** The editable part: the Markdown after the front matter, or the inside of the HTML body. */
  body: string;
}>;

export type NoteCraftNodeKind = "section-group" | "section" | "page";

export interface NoteCraftApi {
  loadPage(path: string): Promise<NoteCraftResult<NoteCraftPage>>;
  /** With `expectedBody`, NoteCraft refuses the save (`conflict`) if the body moved since. */
  savePage(path: string, body: string, expectedBody?: string): Promise<NoteCraftResult<void>>;
  /** Answers the new node's path, which later calls take as it is. */
  createNode(parent: string, kind: NoteCraftNodeKind, title: string): Promise<NoteCraftResult<string>>;
  /** An empty Markdown notebook; answers its path. */
  createNotebook(name: string): Promise<NoteCraftResult<string>>;
  /** Renames a node. Its path does not change: NoteCraft keeps the folder and changes the title. */
  setTitle(path: string, title: string): Promise<NoteCraftResult<void>>;
  /** NoteCraft's tree listing: one node a line, `<indent><title>  [<kind>, <format>]  <path>`. */
  tree(path?: string): Promise<NoteCraftResult<string>>;
  close(): Promise<void>;
}

/** New pages are Markdown: the sections are Markdown, and NoteCraft stores them as written. */
export const NOTECRAFT_MARKDOWN_FORMAT = "cmgfm";

export class NoteCraftCommandApi implements NoteCraftApi {
  readonly #runner: NoteCraftCommandRunner;

  constructor(runner: NoteCraftCommandRunner) {
    this.#runner = runner;
  }

  async loadPage(path: string): Promise<NoteCraftResult<NoteCraftPage>> {
    const result = await this.#runner.execute("page.load", { path });
    if (!result.ok) return result;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.value);
    } catch {
      return { ok: false, error: { kind: "transport", message: `NoteCraft answered page.load with something other than a page: ${result.value.slice(0, 120)}` } };
    }
    if (!isRecord(parsed) || typeof parsed.body !== "string") {
      return { ok: false, error: { kind: "transport", message: "NoteCraft answered page.load without a body." } };
    }
    return {
      ok: true,
      value: {
        format: typeof parsed.format === "string" ? parsed.format : "",
        title: typeof parsed.title === "string" ? parsed.title : "",
        body: parsed.body,
      },
    };
  }

  async savePage(path: string, body: string, expectedBody?: string): Promise<NoteCraftResult<void>> {
    const result = await this.#runner.execute("page.save", {
      path,
      body,
      ...(expectedBody === undefined ? {} : { expected_body: expectedBody }),
      author: "Shorthand",
    });
    return result.ok ? { ok: true, value: undefined } : result;
  }

  createNode(parent: string, kind: NoteCraftNodeKind, title: string): Promise<NoteCraftResult<string>> {
    return this.#path(this.#runner.execute("node.create", { parent, kind, title, format: NOTECRAFT_MARKDOWN_FORMAT }));
  }

  createNotebook(name: string): Promise<NoteCraftResult<string>> {
    return this.#path(this.#runner.execute("notebook.create", { name, format: NOTECRAFT_MARKDOWN_FORMAT, empty: "true" }));
  }

  async setTitle(path: string, title: string): Promise<NoteCraftResult<void>> {
    const result = await this.#runner.execute("node.title", { path, title });
    return result.ok ? { ok: true, value: undefined } : result;
  }

  tree(path?: string): Promise<NoteCraftResult<string>> {
    return this.#runner.execute("tree.read", path === undefined ? {} : { path });
  }

  close(): Promise<void> {
    return this.#runner.close();
  }

  async #path(pending: Promise<NoteCraftResult<string>>): Promise<NoteCraftResult<string>> {
    const result = await pending;
    if (!result.ok) return result;
    // The MCP server renders a string result as itself, so a path arrives bare.
    const path = result.value.trim();
    if (path.length === 0) return { ok: false, error: { kind: "transport", message: "NoteCraft made the node but did not say where." } };
    return { ok: true, value: path };
  }
}

export type NoteCraftTreeNode = Readonly<{ depth: number; title: string; kind: string; path: string }>;

/** Reads NoteCraft's tree listing (`tree.read`) back into nodes. Lines it cannot read are skipped. */
export function parseNoteCraftTree(listing: string): readonly NoteCraftTreeNode[] {
  const nodes: NoteCraftTreeNode[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const match = /^( *)(.*?) {2}\[([a-z-]+)(?:, [^\]]*)?\] {2}(.+)$/.exec(line);
    if (match === null) continue;
    nodes.push({ depth: match[1]!.length / 2, title: match[2]!, kind: match[3]!, path: match[4]!.trim() });
  }
  return nodes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
