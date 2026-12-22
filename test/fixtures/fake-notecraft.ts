import type { NoteCraftApi, NoteCraftNodeKind, NoteCraftPage } from "../../src/notecraft/api.js";
import type { NoteCraftError, NoteCraftResult } from "../../src/notecraft/mcp-client.js";

/**
 * An in-memory NoteCraft that answers the engine commands the sink, resolver and transcript
 * mirror use, by the rules NoteCraft's own engine follows: a save with an expected body is
 * refused when the body moved, a missing node is "not found: …", a renamed node keeps its
 * path, and the tree lists nodes as `tree.read` prints them. It models only what Shorthand
 * uses; the end-to-end test against a real notecraft-cli is what checks the model.
 */

type Node = { kind: "notebook" | NoteCraftNodeKind; title: string; path: string; parent?: string; page?: { format: string; body: string } };

export class FakeNoteCraft implements NoteCraftApi {
  readonly #nodes = new Map<string, Node>();
  #next = 1;
  #busy = false;
  #readOnly = false;
  closed = false;
  /** Every command the fake answered, in order, for tests that check what was sent. */
  readonly calls: string[] = [];

  /** A notebook with a section and a page in it, standing in for the user's own notes. */
  seedForeign(): void {
    const notebook = this.#add({ kind: "notebook", title: "Personal" });
    const section = this.#add({ kind: "section", title: "Ideas", parent: notebook.path });
    this.#add({ kind: "page", title: "Groceries", parent: section.path, page: { format: "cmgfm", body: "* milk\n* bread\n" } });
  }

  addNotebook(title: string): string {
    return this.#add({ kind: "notebook", title }).path;
  }

  addNode(parent: string, kind: NoteCraftNodeKind, title: string, page?: { format: string; body: string }): string {
    return this.#add({ kind, title, parent, ...(page === undefined ? {} : { page }) }).path;
  }

  pageBody(path: string): string | undefined {
    return this.#nodes.get(path)?.page?.body;
  }

  titleOf(path: string): string | undefined {
    return this.#nodes.get(path)?.title;
  }

  /** Writes a page as the window or another program would, moving its body. */
  editExternally(path: string, body: string): void {
    const node = this.#nodes.get(path);
    if (node?.page === undefined) throw new Error(`no page ${path}`);
    node.page.body = body;
  }

  remove(path: string): void {
    for (const key of [...this.#nodes.keys()]) if (key === path || key.startsWith(`${path}/`)) this.#nodes.delete(key);
  }

  setBusy(busy: boolean): void {
    this.#busy = busy;
  }

  setReadOnly(readOnly: boolean): void {
    this.#readOnly = readOnly;
  }

  /** Every page but the given one, for checking that a write touched nothing else. */
  snapshotExcept(path: string | undefined): string {
    return JSON.stringify([...this.#nodes.values()].filter((node) => node.path !== path).map((node) => [node.path, node.title, node.page?.body ?? null]));
  }

  snapshot(): string {
    return this.snapshotExcept(undefined);
  }

  async loadPage(path: string): Promise<NoteCraftResult<NoteCraftPage>> {
    this.calls.push(`page.load ${path}`);
    if (this.#busy) return failure("busy", "the notebook writer is unavailable");
    const node = this.#nodes.get(path);
    if (node === undefined) return failure("not-found", `not found: ${path}`);
    if (node.page === undefined) return failure("not-found", `${path} is not a page`);
    return { ok: true, value: { format: node.page.format, title: node.title, body: node.page.body } };
  }

  async savePage(path: string, body: string, expectedBody?: string): Promise<NoteCraftResult<void>> {
    this.calls.push(`page.save ${path}`);
    if (this.#busy) return failure("busy", "the notebook writer is unavailable");
    const node = this.#nodes.get(path);
    if (node?.page === undefined) return failure("not-found", `not found: ${path}`);
    if (this.#readOnly) return failure("read-only", "this page is locked read only");
    if (expectedBody !== undefined && expectedBody !== node.page.body) {
      return failure("conflict", "This page changed in another window or on disk. Reload it and try again.");
    }
    node.page.body = body;
    return { ok: true, value: undefined };
  }

  async createNode(parent: string, kind: NoteCraftNodeKind, title: string): Promise<NoteCraftResult<string>> {
    this.calls.push(`node.create ${kind} ${title}`);
    if (this.#busy) return failure("busy", "the notebook writer is unavailable");
    if (!this.#nodes.has(parent)) return failure("not-found", `not found: ${parent}`);
    return { ok: true, value: this.addNode(parent, kind, title, kind === "page" ? { format: "cmgfm", body: "" } : undefined) };
  }

  async createNotebook(name: string): Promise<NoteCraftResult<string>> {
    this.calls.push(`notebook.create ${name}`);
    if (this.#busy) return failure("busy", "the notebook writer is unavailable");
    return { ok: true, value: this.addNotebook(name) };
  }

  async setTitle(path: string, title: string): Promise<NoteCraftResult<void>> {
    this.calls.push(`node.title ${path} ${title}`);
    const node = this.#nodes.get(path);
    if (node === undefined) return failure("not-found", `not found: ${path}`);
    node.title = title;
    return { ok: true, value: undefined };
  }

  async tree(path?: string): Promise<NoteCraftResult<string>> {
    this.calls.push("tree.read");
    const lines: string[] = [];
    const walk = (node: Node, depth: number) => {
      const format = node.page === undefined ? "" : `, ${node.page.format === "cmgfm" ? "md" : node.page.format}`;
      lines.push(`${"  ".repeat(depth)}${node.title}  [${node.kind}${format}]  ${node.path}`);
      for (const child of this.#children(node.path)) walk(child, depth + 1);
    };
    if (path !== undefined) {
      const node = this.#nodes.get(path);
      if (node === undefined) return failure("not-found", `not found: ${path}`);
      walk(node, 0);
    } else {
      for (const node of this.#nodes.values()) if (node.parent === undefined) walk(node, 0);
    }
    return { ok: true, value: lines.join("\n") };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  #children(path: string): Node[] {
    return [...this.#nodes.values()].filter((node) => node.parent === path);
  }

  #add(node: Omit<Node, "path">): Node {
    // Folder names NoteCraft picks are its own business; the sink only ever uses the path it is given.
    const path = `${node.parent === undefined ? "" : `${node.parent}/`}n${this.#next++}`;
    const made = { ...node, path };
    this.#nodes.set(path, made);
    return made;
  }
}

function failure(kind: NoteCraftError["kind"], message: string): { ok: false; error: NoteCraftError } {
  return { ok: false, error: { kind, message } };
}
