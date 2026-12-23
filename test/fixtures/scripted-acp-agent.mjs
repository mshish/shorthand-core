#!/usr/bin/env node
// An ACP agent that misbehaves on request. Behaviour by environment:
//   DIE_AFTER=n         exits after answering n prompts
//   SLOW_FIRST=ms       the first process answers its first prompt late, ignoring session/cancel, one turn at a time
//   ASK_PERMISSION=id   asks for permission under that request id before answering
//   SILENT=1            never answers anything
//   STUCK_FIRST=1       the first process answers the handshake, then nothing; told to stop, it talks on
//   LEAVE_BEHIND=1      starts a program that keeps this one's output open after it exits
//   DIE_READING=1       exits as soon as a prompt starts to arrive
// It logs every line it receives to ACP_LOG.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { ACP_LOG, DIE_AFTER, SLOW_FIRST, ASK_PERMISSION, SILENT, DIE_READING, STUCK_FIRST, LEAVE_BEHIND } = process.env;
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const log = (line) => { if (ACP_LOG) appendFileSync(ACP_LOG, `${line}\n`); };
log("start");
const isFirst = !ACP_LOG || readFileSync(ACP_LOG, "utf8").split("\n").filter((line) => line === "start").length === 1;
let stuck = false;
if (STUCK_FIRST && isFirst) process.on("SIGTERM", () => setInterval(() => say("s1", "Left over"), 2));
if (LEAVE_BEHIND) spawn("sleep", ["20"], { stdio: ["ignore", "inherit", "inherit"] });

let sessions = 0;
let prompts = 0;
const waiting = new Map();
let turn = Promise.resolve();

function say(sessionId, heading) {
  send({ method: "session/update", params: { sessionId, update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify({ sections: [{ heading, markdown: "notes" }] }) },
  } } });
}

async function prompt({ id, params }) {
  const n = ++prompts;
  if (n === 1 && SLOW_FIRST && isFirst) await new Promise((resolve) => setTimeout(resolve, Number(SLOW_FIRST)));
  // Long enough for the stuck one's leftovers to arrive in the middle of this turn.
  if (STUCK_FIRST) await new Promise((resolve) => setTimeout(resolve, 200));
  if (ASK_PERMISSION) {
    const requestId = Number(ASK_PERMISSION);
    const reply = new Promise((resolve) => waiting.set(requestId, resolve));
    send({ id: requestId, method: "session/request_permission", params: { sessionId: params.sessionId, options: [
      { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" },
    ] } });
    await reply;
  }
  say(params.sessionId, `Pass ${n}`);
  send({ id, result: { stopReason: "end_turn" } });
  if (DIE_AFTER && n >= Number(DIE_AFTER)) setTimeout(() => process.exit(1), 10);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  log(line);
  const message = JSON.parse(line);
  if (message.method === undefined) { waiting.get(message.id)?.(); return; }
  if (SILENT || stuck) return;
  if (STUCK_FIRST && isFirst && message.method === "session/prompt") {
    stuck = true;
    setInterval(() => {}, 1_000);
    return;
  }
  if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1 } });
  if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: `s${++sessions}` } });
    if (DIE_READING) { process.stdin.pause(); setTimeout(() => process.exit(1), 50); }
  }
  if (message.method === "session/prompt") turn = turn.then(() => prompt(message));
});
