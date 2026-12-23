#!/usr/bin/env node
// An ACP agent that misbehaves on request. Behaviour by environment:
//   DIE_AFTER=n         exits after answering n prompts
//   SLOW_FIRST=ms       answers the first prompt late, ignoring session/cancel, one turn at a time
//   ASK_PERMISSION=id   asks for permission under that request id before answering
//   SILENT=1            never answers anything
//   DIE_READING=1       exits as soon as a prompt starts to arrive
// It logs every line it receives to ACP_LOG.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { ACP_LOG, DIE_AFTER, SLOW_FIRST, ASK_PERMISSION, SILENT, DIE_READING } = process.env;
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const log = (line) => { if (ACP_LOG) appendFileSync(ACP_LOG, `${line}\n`); };
log("start");

let sessions = 0;
let prompts = 0;
const waiting = new Map();
let turn = Promise.resolve();

async function prompt({ id, params }) {
  const n = ++prompts;
  if (n === 1 && SLOW_FIRST) await new Promise((resolve) => setTimeout(resolve, Number(SLOW_FIRST)));
  if (ASK_PERMISSION) {
    const requestId = Number(ASK_PERMISSION);
    const reply = new Promise((resolve) => waiting.set(requestId, resolve));
    send({ id: requestId, method: "session/request_permission", params: { sessionId: params.sessionId, options: [
      { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" },
    ] } });
    await reply;
  }
  send({ method: "session/update", params: { sessionId: params.sessionId, update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify({ sections: [{ heading: `Pass ${n}`, markdown: "notes" }] }) },
  } } });
  send({ id, result: { stopReason: "end_turn" } });
  if (DIE_AFTER && n >= Number(DIE_AFTER)) setTimeout(() => process.exit(1), 10);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  log(line);
  const message = JSON.parse(line);
  if (message.method === undefined) { waiting.get(message.id)?.(); return; }
  if (SILENT) return;
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1 } });
  if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: `s${++sessions}` } });
    if (DIE_READING) { process.stdin.pause(); setTimeout(() => process.exit(1), 50); }
  }
  if (message.method === "session/prompt") turn = turn.then(() => prompt(message));
});
