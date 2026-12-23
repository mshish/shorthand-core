import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { docs } from "@googleapis/docs";
import { UserRefreshClient } from "google-auth-library";
import { runFinalEnhancementWithRetries } from "../bin/shorthand-notes.js";
import type { AgentClient } from "../src/agent/contract.js";
import { EnhanceRunner } from "../src/agent/runner.js";
import type { TokenProvider } from "../src/auth/token-provider.js";
import { GOOGLE_REQUEST_TIMEOUT_MS, GoogleApiDocsClient } from "../src/google/docs-client.js";
import { GoogleDocsNoteSink } from "../src/google/docs-sink.js";
import { defaultRefresher } from "../src/google/file-token-provider.js";
import { GoogleTranscriptMirror } from "../src/google/transcript-mirror.js";
import { FakeDocs } from "./fixtures/fake-docs.js";

/**
 * What a bad connection does to a meeting's notes, through the real client, sink and runner.
 * Each of these used to end with notes missing after the network was back.
 */
const token: TokenProvider = { getAccessToken: async () => ({ ok: true, token: "t" }) };
const quiet = { error() {}, info() {} };

function setup() {
  const fake = new FakeDocs();
  const real = fake.resource() as unknown as { documents: Record<"get" | "batchUpdate", (...args: unknown[]) => Promise<unknown>> };
  const network = { down: false };
  const gated = (name: "get" | "batchUpdate") => async (...args: unknown[]) => {
    if (network.down) throw Object.assign(new Error("getaddrinfo ENOTFOUND docs.googleapis.com"), { code: "ENOTFOUND" });
    return real.documents[name](...args);
  };
  const resource = { documents: { get: gated("get"), batchUpdate: gated("batchUpdate") } };
  const sink = new GoogleDocsNoteSink({ documentId: "d1", tabId: "owned", api: new GoogleApiDocsClient(token, resource as never) });
  const prompts: string[] = [];
  const agent: AgentClient = {
    query: async (request) => {
      prompts.push(request.prompt);
      return {
        structuredOutput: { sections: [{ heading: "Notes", markdown: `pass ${prompts.length}` }], meetingStatus: { ended: false, reason: "" }, meetingTitle: "" },
        sessionId: "s",
      };
    },
  };
  const runner = new EnhanceRunner({ sink, agent, minNewChars: 1, minIntervalMs: 0, logger: quiet });
  return { fake, network, runner, prompts };
}

describe("a Google Docs capture on a bad connection", () => {
  test("takes notes again once the network is back, with everything said meanwhile", async () => {
    const { network, runner, prompts } = setup();
    network.down = true;
    for (const line of ["one", "two", "three", "four", "five"]) {
      runner.appendTranscript(line);
      expect((await runner.tick()).status).toBe("requeued");
      expect(runner.state.enhancementEnabled).toBe(true);
    }
    network.down = false;
    expect((await runner.enhanceNow("link")).status).toBe("completed");
    expect(prompts.join("")).toContain("one\\ntwo\\nthree\\nfour\\nfive");
    runner.stop();
  });

  test.each([500, 502, 503, 504])("writes the closing notes when the first try gets a %d", async (status) => {
    const { fake, runner } = setup();
    fake.failBatch = (_requests, batchNumber) => (batchNumber === 0 ? status : undefined);
    runner.appendTranscript("the last thing said");
    expect((await runFinalEnhancementWithRetries(runner, async () => {})).status).toBe("completed");
    expect(JSON.stringify(fake.document())).toContain("pass 2");
    runner.stop();
  });
});

describe("a Google request that never gets an answer", () => {
  /** Accepts connections and says nothing, like a socket left over from before a sleep. */
  async function withSilentServer(run: (url: string) => Promise<void>): Promise<void> {
    const server: Server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  test("does not hold the transcript copy, and so the closing notes, open for good", async () => {
    await withSilentServer(async (rootUrl) => {
      const api = new GoogleApiDocsClient(token, docs({ version: "v1", rootUrl }), { requestTimeoutMs: 100 });
      const errors: string[] = [];
      const mirror = new GoogleTranscriptMirror({ api, documentId: "d", tabId: "t", intervalMs: 10, onError: (message) => errors.push(message) });
      mirror.offer("## A\nhello");
      await mirror.close();
      expect(errors).toHaveLength(1);
      const sink = new GoogleDocsNoteSink({ documentId: "d", tabId: "t", api });
      expect(await sink.read()).toMatchObject({ ok: false, error: { code: "busy" } });
    });
  }, 10_000);

  test("is bounded for a token refresh too", async () => {
    let built: UserRefreshClient | undefined;
    const original = UserRefreshClient.fromJSON;
    UserRefreshClient.fromJSON = (json) => {
      built = original.call(UserRefreshClient, json);
      built.getAccessToken = (async () => ({ token: "t" })) as never;
      return built;
    };
    try {
      await defaultRefresher()({ type: "authorized_user", client_id: "a", client_secret: "b", refresh_token: "c" });
    } finally {
      UserRefreshClient.fromJSON = original;
    }
    expect(built!.transporter.defaults.timeout).toBe(GOOGLE_REQUEST_TIMEOUT_MS);
  });
});
