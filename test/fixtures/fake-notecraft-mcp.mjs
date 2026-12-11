// A stand-in for `notecraft-cli mcp`: newline-delimited JSON-RPC over stdio, answering
// initialize and `tools/call execute` the way NoteCraft's server does (docs/mcp.md). Its
// behaviour comes from FAKE_NOTECRAFT_MODE so one script covers every client test.
import { createInterface } from "node:readline";

const mode = process.env.FAKE_NOTECRAFT_MODE ?? "ok";
const pages = new Map([["Shorthand/Meetings/standup", "## Summary\n\nDone.\n"]]);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (value, isError = false) => ({ content: [{ type: "text", text: value }], isError });

if (mode === "not-mcp") {
  process.stdout.write("hello, I am not an MCP server\n");
}
process.stderr.write(`args: ${process.argv.slice(2).join(" ")}\n`);

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    if (mode === "not-mcp") return send({ jsonrpc: "2.0", id: message.id, result: {} });
    return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notecraft", version: "0" } } });
  }
  if (message.id === undefined) return;
  if (message.method !== "tools/call" || message.params?.name !== "execute") {
    return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
  const { command, params } = message.params.arguments;
  if (mode === "silent") return;
  if (command === "die") {
    process.stderr.write("panicked at the fake's request\n");
    process.exit(3);
  }
  if (command === "args") return send({ jsonrpc: "2.0", id: message.id, result: text(process.argv.slice(2).join(" ")) });
  if (command === "page.load") {
    const body = pages.get(params.path);
    if (body === undefined) return send({ jsonrpc: "2.0", id: message.id, result: text(`not found: ${params.path}`, true) });
    return send({ jsonrpc: "2.0", id: message.id, result: text(JSON.stringify({ format: "cmgfm", title: "Standup", body }, null, 2)) });
  }
  if (command === "page.save") {
    const current = pages.get(params.path);
    if (current === undefined) return send({ jsonrpc: "2.0", id: message.id, result: text(`not found: ${params.path}`, true) });
    if (params.expected_body !== undefined && params.expected_body !== current) {
      return send({ jsonrpc: "2.0", id: message.id, result: text("This page changed in another window or on disk. Reload it and try again.", true) });
    }
    pages.set(params.path, params.body);
    return send({ jsonrpc: "2.0", id: message.id, result: text("2026-12-11T14:00:00Z") });
  }
  if (command === "node.create") {
    return send({ jsonrpc: "2.0", id: message.id, result: text(`/notebooks/${params.parent}/${params.title.toLowerCase()}\n`) });
  }
  send({ jsonrpc: "2.0", id: message.id, result: text(`unknown command: ${command}`, true) });
});
