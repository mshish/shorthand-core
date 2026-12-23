import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgentClient } from "../src/agent/acp-client.js";
import { buildSectionOutputSchema, ENHANCEMENT_SAFETY_PREAMBLE, type AgentQueryRequest } from "../src/agent/contract.js";
import { EnhanceRunner } from "../src/agent/runner.js";

/** A real ACP agent process, because what these guard is how the client copes with one. */
const AGENT = join(process.cwd(), "test", "fixtures", "scripted-acp-agent.mjs");
const scratch: string[] = [];
const clients: AcpAgentClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.dispose()));
  await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function agent(environment: Record<string, string> = {}, timeoutMs = 2_000) {
  const directory = await mkdtemp(join(tmpdir(), ".acp-recovery-test-"));
  scratch.push(directory);
  const log = join(directory, "log");
  const client = new AcpAgentClient({
    transport: { type: "stdio", command: "node", args: [AGENT], env: { ...process.env, ACP_LOG: log, ...environment } },
    timeoutMs,
  });
  clients.push(client);
  return { client, received: async () => (await readFile(log, "utf8")).split("\n") };
}

function request(overrides: Partial<AgentQueryRequest> = {}): AgentQueryRequest {
  return { prompt: "the transcript", systemPrompt: "the rules", tools: [], settingSources: [], maxTurns: 1, outputSchema: buildSectionOutputSchema(), ...overrides };
}

const heading = (output: unknown) => (output as { sections: { heading: string }[] }).sections[0]!.heading;

describe("AcpAgentClient sends the whole request", () => {
  test("including the safety rules and the user's guidance, which ACP has no field for", async () => {
    const { client, received } = await agent();
    await client.query(request({ systemPrompt: `${ENHANCEMENT_SAFETY_PREAMBLE}\n\nWrite like a pirate.` }));
    const sent = (await received()).map((line) => { try { return JSON.parse(line); } catch { return {}; } }).find((message) => message.method === "session/prompt");
    const text: string = sent.params.prompt[0].text;
    expect(text).toStartWith(ENHANCEMENT_SAFETY_PREAMBLE);
    expect(text).toContain("Write like a pirate.");
    expect(text).toContain("the transcript");
    for (const key of Object.keys((buildSectionOutputSchema() as { properties: object }).properties)) expect(text).toContain(`"${key}"`);
  });
});

describe("AcpAgentClient carries on after", () => {
  test("the agent process dies", async () => {
    const { client, received } = await agent({ DIE_AFTER: "1" });
    const first = await client.query(request());
    expect(heading(first.structuredOutput)).toBe("Pass 1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = await client.query(request({ sessionId: first.sessionId }));
    expect(heading(second.structuredOutput)).toBe("Pass 1");
    expect((await received()).filter((line) => line === "start")).toHaveLength(2);
  });

  test("a turn that timed out, without reading its late answer as the next one's", async () => {
    const { client, received } = await agent({ SLOW_FIRST: "1500" }, 1_000);
    await expect(client.query(request())).rejects.toThrow("timed out");
    const next = await client.query(request({ sessionId: "s1" }));
    expect(next.diagnostics).toBeUndefined();
    expect(heading(next.structuredOutput)).toBe("Pass 1");
    expect((await received()).filter((line) => line === "start")).toHaveLength(2);
  });

  test("the agent gets stuck, on the very next query, without the words of one that talks on when told to stop", async () => {
    const { client, received } = await agent({ STUCK_FIRST: "1" }, 1_000);
    await expect(client.query(request())).rejects.toThrow("timed out");
    expect(heading((await client.query(request())).structuredOutput)).toBe("Pass 1");
    expect((await received()).filter((line) => line === "start")).toHaveLength(2);
  });

  test("the agent dies while a program it started keeps its output open", async () => {
    const { client } = await agent({ DIE_AFTER: "1", LEAVE_BEHIND: "1" });
    await client.query(request());
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(heading((await client.query(request())).structuredOutput)).toBe("Pass 1");
  });

  // 3 is also the id of our own session/prompt request.
  test.each(["100", "3"])("the agent asks for permission (request id %s), by refusing", async (id) => {
    const { client, received } = await agent({ ASK_PERMISSION: id });
    expect(heading((await client.query(request())).structuredOutput)).toBe("Pass 1");
    expect((await received()).some((line) => line.includes('"optionId":"no"'))).toBe(true);
  });
});

describe("AcpAgentClient leaves the deadline to its caller", () => {
  test("when the request carries a signal and no timeout was set", async () => {
    const delays: unknown[] = [];
    const original = globalThis.setTimeout;
    const { client } = await agent();
    const unbounded = new AcpAgentClient({ transport: { type: "stdio", command: "node", args: [AGENT], env: process.env } });
    clients.push(unbounded);
    globalThis.setTimeout = ((handler: () => void, delay?: number) => { delays.push(delay); return original(handler, delay); }) as never;
    try {
      await unbounded.query(request({ signal: new AbortController().signal }));
    } finally {
      globalThis.setTimeout = original;
    }
    // Two handshake requests, and no third bound on the prompt itself.
    expect(delays.filter((delay) => delay === 60_000)).toHaveLength(2);
    void client;
  });

  test("so a stop during an unanswered handshake is immediate", async () => {
    const { client } = await agent({ SILENT: "1" }, 5_000);
    const runner = new EnhanceRunner({
      sink: {
        describe: "test",
        read: async () => ({ ok: true, value: { sections: [], userNotes: "", revision: "1" } }),
        write: async () => ({ status: "written", revision: "2" }),
      },
      agent: client,
      logger: { error() {}, info() {} },
    });
    runner.appendTranscript("hello");
    void runner.enhanceNow("tick");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stoppedAt = Date.now();
    await runner.dispose();
    expect(Date.now() - stoppedAt).toBeLessThan(1_000);
  });
});

/**
 * In its own Node process: the failure is an unhandled stream error, which takes down whatever
 * process it happens in. Node because that is how the engine reports a broken pipe; the prompt
 * is large so that it is still being written when the agent goes away.
 */
test("an agent that dies while reading a prompt does not take the capture down with it", async () => {
  const directory = await mkdtemp(join(process.cwd(), "test", ".acp-epipe-"));
  scratch.push(directory);
  const bundle = join(directory, "client.mjs");
  const built = await Bun.build({ entrypoints: [join(process.cwd(), "src", "agent", "acp-client.ts")], target: "node", format: "esm" });
  await writeFile(bundle, await built.outputs[0]!.text());
  const script = join(directory, "run.mjs");
  await writeFile(script, `import { AcpAgentClient } from ${JSON.stringify(bundle)};
const client = new AcpAgentClient({ transport: { type: "stdio", command: process.execPath, args: [${JSON.stringify(AGENT)}], env: { ...process.env, DIE_READING: "1" } }, timeoutMs: 3000 });
await client.query({ prompt: "x".repeat(2_000_000), systemPrompt: "", tools: [], settingSources: [], maxTurns: 1, outputSchema: {} }).catch((error) => console.log("rejected: " + error.message));
await new Promise((resolve) => setTimeout(resolve, 200));
console.log("still running");
await client.dispose();`);
  const output = await new Promise<string>((resolve) => {
    const child = spawn("node", [script], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
    child.once("close", () => resolve(text));
  });
  expect(output).toContain("rejected: ACP agent child process closed unexpectedly");
  expect(output).toContain("still running");
}, 15_000);
