#!/usr/bin/env node
// Plays the JSON script named by SHORTHAND_FAKE_SCRIPT: one entry per connection, each
// `{ steps: [[delayMs, record], ...], exit?: code }`. The last entry repeats. Without
// `exit` the stream stays open, the way the real app's does between recordings.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const path = process.env.SHORTHAND_FAKE_SCRIPT;
const script = JSON.parse(readFileSync(path, "utf8"));
const statePath = `${path}.generation`;
const generation = existsSync(statePath) ? Number(readFileSync(statePath, "utf8")) : 0;
writeFileSync(statePath, String(generation + 1));
const connection = script[Math.min(generation, script.length - 1)];

process.once("SIGTERM", () => process.exit(0));
for (const [delayMs, record] of connection.steps) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  process.stdout.write(`${JSON.stringify(record)}\n`);
}
if (connection.exit !== undefined) process.exitCode = connection.exit;
else setInterval(() => {}, 1_000);
