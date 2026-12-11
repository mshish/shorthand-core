import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NoteCraftCommandApi } from "../src/notecraft/api.js";
import { classifyToolError, NoteCraftMcpClient, noteCraftExecutable } from "../src/notecraft/mcp-client.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-notecraft-mcp.mjs", import.meta.url));

/** Runs the fake server under this Node: the client spawns `<node> <fixture> mcp …`. */
function client(mode = "ok", options: { notebooksFolder?: string; callTimeoutMs?: number } = {}): NoteCraftMcpClient {
  return new NoteCraftMcpClient({
    executable: process.execPath,
    environment: { ...process.env, FAKE_NOTECRAFT_MODE: mode },
    ...options,
    // Put the fixture in front of the arguments the client chose.
    spawnFn: ((command: string, args: readonly string[], spawnOptions: Parameters<typeof spawn>[2]) =>
      spawn(command, [FIXTURE, ...args], spawnOptions)) as typeof spawn,
  });
}

describe("NoteCraftMcpClient", () => {
  test("starts the server headless, with the notebooks folder when given", async () => {
    const runner = client("ok", { notebooksFolder: "/tmp/notebooks" });
    try {
      expect(await runner.execute("args", {})).toEqual({ ok: true, value: "mcp --notebooks /tmp/notebooks" });
    } finally {
      await runner.close();
    }
  });

  test("loads and saves a page through execute, and a moved body is a conflict", async () => {
    const api = new NoteCraftCommandApi(client());
    try {
      const page = await api.loadPage("Shorthand/Meetings/standup");
      expect(page).toEqual({ ok: true, value: { format: "cmgfm", title: "Standup", body: "## Summary\n\nDone.\n" } });
      expect(await api.savePage("Shorthand/Meetings/standup", "## Summary\n\nRevised.\n", "## Summary\n\nDone.\n")).toEqual({ ok: true, value: undefined });
      const stale = await api.savePage("Shorthand/Meetings/standup", "## Summary\n\nAgain.\n", "## Summary\n\nDone.\n");
      expect(!stale.ok && stale.error.kind).toBe("conflict");
      const missing = await api.loadPage("nowhere");
      expect(!missing.ok && missing.error.kind).toBe("not-found");
      expect(await api.createNode("Shorthand/Meetings", "page", "Standup")).toEqual({ ok: true, value: "/notebooks/Shorthand/Meetings/standup" });
    } finally {
      await api.close();
    }
  });

  test("a server that dies fails the call with its last words, and the next call starts a new one", async () => {
    const runner = client();
    try {
      const died = await runner.execute("die", {});
      expect(died.ok).toBe(false);
      if (!died.ok) {
        expect(died.error.kind).toBe("transport");
        expect(died.error.message).toContain("panicked at the fake's request");
      }
      expect((await runner.execute("args", {})).ok).toBe(true);
    } finally {
      await runner.close();
    }
  });

  test("a program that is not an MCP server is reported, not hung on", async () => {
    const runner = client("not-mcp");
    try {
      const result = await runner.execute("args", {});
      expect(!result.ok && result.error.message).toContain("did not answer like an MCP server");
    } finally {
      await runner.close();
    }
  });

  test("a call the server never answers times out", async () => {
    const runner = client("silent", { callTimeoutMs: 200 });
    try {
      const result = await runner.execute("page.load", { path: "x" });
      expect(!result.ok && result.error.message).toContain("did not answer tools/call");
    } finally {
      await runner.close();
    }
  });

  test("a missing notecraft-cli says how to fix it", async () => {
    const runner = new NoteCraftMcpClient({ executable: "/no/such/notecraft-cli" });
    const result = await runner.execute("tree.read", {});
    expect(!result.ok && result.error.message).toContain("was not found. Install NoteCraft");
    await runner.close();
  });

  test("the executable comes from the host, then NOTECRAFT_CLI, then the PATH", () => {
    expect(noteCraftExecutable("/opt/nc", { NOTECRAFT_CLI: "/env/nc" })).toBe("/opt/nc");
    expect(noteCraftExecutable(undefined, { NOTECRAFT_CLI: "/env/nc" })).toBe("/env/nc");
    expect(noteCraftExecutable(undefined, {})).toBe("notecraft-cli");
  });

  test("NoteCraft's error wording picks the error kind", () => {
    expect(classifyToolError("This page changed in another window or on disk. Reload it.")).toBe("conflict");
    expect(classifyToolError("not found: Work/Calls")).toBe("not-found");
    expect(classifyToolError("this page is locked read only")).toBe("read-only");
    expect(classifyToolError("the notebook writer is unavailable")).toBe("busy");
    expect(classifyToolError("this page is too large to save")).toBe("refused");
  });
});
