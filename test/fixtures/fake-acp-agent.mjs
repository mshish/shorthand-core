#!/usr/bin/env node
// The smallest ACP agent that can answer a note-taking pass. Like a real one, it runs until
// it is stopped, which is what a capture that never disposes of it hangs on.
import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const output = {
  sections: [{ heading: "Summary", markdown: "From the ACP agent" }],
  meetingStatus: { ended: false, reason: "" },
  meetingTitle: "",
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") send({ id, result: { sessionId: "s1" } });
  if (method === "session/prompt") {
    send({
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(output) } } },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
});
setInterval(() => {}, 1_000);
