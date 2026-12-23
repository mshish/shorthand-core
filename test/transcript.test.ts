import { describe, expect, test } from "bun:test";
import type { WireEvent } from "../src/stream/client.js";
import { enhancementDelta, TranscriptStore } from "../src/stream/transcript.js";

const begin = (session: number): WireEvent => ({
  t: "begin",
  session,
  streaming: true,
  session_elapsed_ms: 0,
});
const partial = (session: number, speaker: "me" | "them", committed: string, elapsed: number, emitted_at?: string): WireEvent => ({
  t: "partial",
  session,
  speaker,
  committed,
  tentative: "",
  session_elapsed_ms: elapsed,
  ...(emitted_at === undefined ? {} : { emitted_at }),
});

describe("TranscriptStore", () => {
  test("keys speaker state by connection generation, session, and speaker", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(1));
    store.ingest(0, partial(1, "me", "before restart", 10));
    store.markConnectionEnded(0);
    store.ingest(1, begin(1));
    store.ingest(1, partial(1, "me", "after restart", 20));
    expect(store.snapshots().map((snapshot) => snapshot.speakers[0]?.text)).toEqual([
      "before restart",
      "after restart",
    ]);
  });

  test("emits only the newly committed suffix for extending snapshots", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(3));
    expect(store.ingest(0, partial(3, "me", "hello ", 100))).toMatchObject({ action: "append", delta: "hello " });
    expect(store.ingest(0, partial(3, "me", "hello world", 200))).toMatchObject({ action: "append", delta: "world" });
  });

  test("a correction keeps the right words when a speaker's timestamps stepped backwards", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(4));
    store.ingest(0, partial(4, "me", "first ", 500));
    store.ingest(0, partial(4, "me", "first second ", 300));
    const update = store.ingest(0, partial(4, "me", "first other", 600));
    expect(update).toMatchObject({ action: "rewrite-tail", delta: "other", preservedPrefixLength: 6 });
    expect(update!.snapshot.commits.map(({ text }) => text)).toEqual(["first ", "other"]);
  });

  test("replaces a non-extending committed prefix and requests a tail rewrite", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(4));
    store.ingest(0, partial(4, "me", "hello", 100));
    const update = store.ingest(0, partial(4, "me", "hullo", 200));
    expect(update).toMatchObject({ action: "rewrite-tail", delta: "ullo", preservedPrefixLength: 1 });
    expect(update?.snapshot.speakers[0]?.text).toBe("hullo");
  });

  test("preserves commit timestamps for the surviving prefix of a rewritten tail", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(4));
    store.ingest(0, partial(4, "me", "hello", 100));
    const update = store.ingest(0, partial(4, "me", "help", 200));
    expect(update?.snapshot.commits).toEqual([
      expect.objectContaining({ text: "hel", commitMs: 100 }),
      expect.objectContaining({ text: "p", commitMs: 200 }),
    ]);
  });

  test("does not re-date a speaker lane for an identical snapshot", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(4));
    store.ingest(0, partial(4, "me", "hello", 100));
    expect(store.ingest(0, partial(4, "me", "hello", 900))).toBeNull();
    expect(store.snapshots()[0]?.speakers[0]?.commitMs).toBe(100);
  });

  test("single-lane final authoritatively replaces partial text", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(5));
    store.ingest(0, partial(5, "me", "hello world", 100));
    const update = store.ingest(0, {
      t: "final", session: 5, speaker: "me", text: "Hello, world.", session_elapsed_ms: 150,
    });
    expect(update).toMatchObject({ action: "replace-session", snapshot: { terminalReason: "final" } });
    expect(store.transcriptText()).toBe("Hello, world.");
  });

  test("final replacement sends only the previously unseen tail to enhancement", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(5));
    store.ingest(0, partial(5, "me", "hello world this is a long first chunk", 100));
    store.ingest(0, partial(5, "me", "hello world this is a long first chunk plus more", 120));
    const update = store.ingest(0, {
      t: "final", session: 5, speaker: "me", text: "Hello world, this is a long first chunk plus more.", session_elapsed_ms: 150,
    });
    expect(update).not.toBeNull();
    expect(enhancementDelta(update!)).not.toContain("Hello world, this is a long first chunk");
  });

  /** What the note taker is sent for the final, after these partials. */
  const sentWithFinal = (partials: ReadonlyArray<readonly ["me" | "them", string]>, text: string, speaker?: "me" | "them"): string => {
    const store = new TranscriptStore();
    store.ingest(0, begin(1));
    partials.forEach(([lane, committed], index) => store.ingest(0, partial(1, lane, committed, index + 1)));
    return enhancementDelta(store.ingest(0, { t: "final", session: 1, text, session_elapsed_ms: 900, ...(speaker === undefined ? {} : { speaker }) })!);
  };
  const numbered = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index));

  test("a decision heard only in the final is sent, however much tidying shortened the rest", () => {
    const raw = numbered(30, (index) => `Um, uh, point ${index} is fine.`).join(" ");
    const tidied = numbered(30, (index) => `Point ${index} is fine.`).join(" ");
    const sent = sentWithFinal([["me", raw]], `${tidied} Decision: we cancel the March launch.`, "me");
    expect(sent).toEndWith("] Decision: we cancel the March launch.");
  });

  test.each([
    ["said again at the end", "Okay.", "Dana owns refunds from Monday. Ship the fix Friday. Okay."],
    ["tidied away, then said later", "So", "Cancel the Acme contract on Friday, so tell Dana today."],
  ])("an opening word %s does not count everything before it as sent", (_when, opening, text) => {
    expect(sentWithFinal([["me", opening]], text, "me")).toEndWith(`] ${text}`);
  });

  test("words are still found after a long stretch the final left out", () => {
    const loop = numbered(450, (index) => `loop${index}`).join(" ");
    const after = numbered(30, (index) => `later${index}`).join(" ");
    const sent = sentWithFinal([["me", `We start now. ${loop} I think we should do that. ${after}`]],
      `We start now. I think we should do that. ${after} Refund Acme now. I think we should do that.`, "me");
    expect(sent).toEndWith("] Refund Acme now. I think we should do that.");
  });

  test("a two-speaker final sends only the turns the partials did not", () => {
    const me = numbered(40, (index) => `Question ${index} about the rollout.`);
    const them = numbered(40, (index) => `Answer ${index} is yes.`);
    const partials = me.flatMap((_, index) => [["me", me.slice(0, index + 1).join(" ")], ["them", them.slice(0, index + 1).join(" ")]] as const);
    const turns = me.flatMap((line, index) => [`Me: ${line}`, `Them: ${them[index]}`]);
    expect(sentWithFinal(partials, turns.join("\n"))).toBe("");
    expect(sentWithFinal(partials, [...turns, "Me: Okay.", "Them: Dana owns it: refunds."].join("\n")))
      .toEndWith("] Me: Okay.\nThem: Dana owns it: refunds.");
  });

  test("a phrase said before does not hide what is new around it", () => {
    const before = "At the end of the day it ships. Yes. I think we should do that.";
    expect(sentWithFinal([["me", before]], `${before} Cancel the March launch. Yes I think we should do that.`, "me"))
      .toEndWith("] Cancel the March launch. Yes I think we should do that.");

    const turns = ["Me: At the end of the day it ships.", "Them: Yes. I like that."];
    const partials = [["me", "At the end of the day it ships."], ["them", "Yes. I like that."]] as const;
    const added = ["Me: Refund Acme, because at the end of the day it is broken.", "Them: Yes."];
    expect(sentWithFinal(partials, [...turns, ...added].join("\n"))).toEndWith(`] ${added.join("\n")}`);
  });

  test("a speaker the partials never had is sent whole, whatever the labels are called", () => {
    const them = "The budget is approved and the hiring freeze is over.";
    expect(sentWithFinal([["them", them]], `Tú: Perfecto, gracias.\nSistema: ${them}`)).toEndWith("] Tú: Perfecto, gracias.");
  });

  test("finds its place in a language written without spaces, even when the final changes script", () => {
    const said = "我们今天讨论预算和下一个季度的计划";
    expect(sentWithFinal([["me", said]], `${said}。然后发布。`, "me")).toEndWith("] 然后发布。");
    // Simplified partials, Traditional final.
    expect(sentWithFinal([["me", said]], "我們今天討論預算和下一個季度的計劃。然後發布。", "me")).not.toContain("今天");
  });

  test("a final with nothing in common with the partials is sent whole", () => {
    expect(sentWithFinal([["me", "static noise here only"]], "The real words that were said.", "me")).toEndWith("] The real words that were said.");
  });

  test("late lane interleaving emits only that lane delta and never re-sends later commits", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(12));
    enhancementDelta(store.ingest(0, partial(12, "me", "AAA", 100))!);
    enhancementDelta(store.ingest(0, partial(12, "me", "AAA BBB", 300))!);
    const lateLane = store.ingest(0, partial(12, "them", "ZZZ", 200));
    expect(enhancementDelta(lateLane!)).toBe("them: ZZZ");
    expect(enhancementDelta(lateLane!)).not.toContain("BBB");
  });

  test("dual-lane final without speaker replaces both partial lanes", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(6));
    store.ingest(0, partial(6, "me", "Can you hear me?", 100));
    store.ingest(0, partial(6, "them", "Yes", 200));
    store.ingest(0, {
      t: "final", session: 6, text: "Me: Can you hear me?\nThem: Yes, clearly.", session_elapsed_ms: 250,
    });
    expect(store.transcriptText()).toBe("Me: Can you hear me?\nThem: Yes, clearly.");
    expect(store.snapshots()[0]?.final?.speaker).toBeUndefined();
  });

  test("orders lanes by session_elapsed_ms and never emitted_at", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(7));
    store.ingest(0, partial(7, "me", "later commit", 200, "2000-01-01T00:00:00-05:00"));
    store.ingest(0, partial(7, "them", "earlier commit", 100, "2099-01-01T00:00:00-05:00"));
    expect(store.snapshots()[0]?.speakers.map((speaker) => speaker.speaker)).toEqual(["them", "me"]);
  });

  test("interleaves transcriptText by commit order", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(7));
    store.ingest(0, partial(7, "me", "first", 100));
    store.ingest(0, partial(7, "them", "second", 200));
    store.ingest(0, partial(7, "me", "first third", 300));
    expect(store.transcriptText()).toBe("me: first\nthem: second\nme:  third");
  });

  test("a snapshot is in the order things were said, and later updates never change it", () => {
    const store = new TranscriptStore();
    store.ingest(0, begin(1));
    store.ingest(0, partial(1, "me", "first ", 100));
    store.ingest(0, partial(1, "them", "third ", 300));
    // The other lane can be a moment behind, so an earlier commit arrives after a later one.
    const update = store.ingest(0, partial(1, "me", "first second ", 200))!;
    expect(update.snapshot.commits.map((commit) => commit.text)).toEqual(["first ", "second ", "third "]);
    const before = structuredClone(update.snapshot);
    store.ingest(0, partial(1, "them", "third fourth", 400));
    store.ingest(0, partial(1, "me", "rewritten ", 500));
    store.ingest(0, { t: "final", session: 1, text: "me: everything else", session_elapsed_ms: 600 });
    expect(update.snapshot).toEqual(before);
  });

  test("orders a stampless stream by monotonic arrival and marks commits unstamped", () => {
    const store = new TranscriptStore();
    store.ingest(0, { t: "begin", session: 11, streaming: true, unstamped: true });
    store.ingest(0, { t: "partial", session: 11, speaker: "me", committed: "one", tentative: "", unstamped: true });
    store.ingest(0, { t: "partial", session: 11, speaker: "them", committed: "two", tentative: "", unstamped: true });
    expect(store.snapshots()[0]?.commits).toEqual([
      expect.objectContaining({ speaker: "me", commitMs: 1, unstamped: true }),
      expect.objectContaining({ speaker: "them", commitMs: 2, unstamped: true }),
    ]);
  });

  test("distinguishes every terminal reason from an incomplete disconnect", () => {
    for (const terminal of ["final", "no_speech", "cancel", "error"] as const) {
      const store = new TranscriptStore();
      store.ingest(0, begin(8));
      const event: WireEvent = terminal === "final"
        ? { t: "final", session: 8, speaker: "me", text: "done", session_elapsed_ms: 10 }
        : terminal === "error"
          ? { t: "error", session: 8, message: "failed", session_elapsed_ms: 10 }
          : { t: terminal, session: 8, session_elapsed_ms: 10 };
      store.ingest(0, event);
      expect(store.snapshots()[0]).toMatchObject({ status: "terminal", terminalReason: terminal });
    }

    const disconnected = new TranscriptStore();
    disconnected.ingest(0, begin(9));
    expect(disconnected.markConnectionEnded(0)[0]?.snapshot.status).toBe("incomplete");
  });
});
