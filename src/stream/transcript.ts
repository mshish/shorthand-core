import type { WireEvent } from "./client.js";

export type Speaker = "me" | "them";
export type SessionStatus = "active" | "terminal" | "incomplete";
export type TerminalReason = "final" | "no_speech" | "cancel" | "error";

export type TranscriptCommit = Readonly<{
  speaker: Speaker;
  text: string;
  commitMs: number;
  unstamped: boolean;
  sequence: number;
}>;

export type SpeakerTranscript = {
  speaker: Speaker;
  text: string;
  commitMs: number;
  unstamped: boolean;
};

export type FinalTranscript = {
  text: string;
  speaker?: Speaker;
  commitMs: number;
  unstamped: boolean;
};

export type SessionSnapshot = {
  connectionGeneration: number;
  session: number;
  status: SessionStatus;
  terminalReason?: TerminalReason;
  speakers: readonly SpeakerTranscript[];
  commits: readonly TranscriptCommit[];
  final?: FinalTranscript;
};

export type TranscriptUpdate = {
  action: "begin" | "append" | "rewrite-tail" | "replace-session" | "terminate" | "incomplete";
  delta?: string;
  speaker?: Speaker;
  commitMs?: number;
  unstamped?: boolean;
  preservedPrefixLength?: number;
  snapshot: SessionSnapshot;
};

type MutableSession = {
  connectionGeneration: number;
  session: number;
  status: SessionStatus;
  terminalReason?: TerminalReason;
  speakerText: Map<Speaker, string>;
  commits: TranscriptCommit[];
  orderingFloor: number;
  final?: FinalTranscript;
};

export function sessionKey(connectionGeneration: number, session: number): string {
  return `${connectionGeneration}:${session}`;
}

function longestCommonPrefix(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

export class TranscriptStore {
  readonly #sessions = new Map<string, MutableSession>();
  #sequence = 0;

  ingest(connectionGeneration: number, event: WireEvent): TranscriptUpdate | null {
    // `capture_state`/`refused`/`start_failed` are connection-state and control-response
    // records, not session events, exactly like `hello` — see client.ts's `WireEvent`
    // comment. None of the three belongs to a capture, so a transcript store has nothing to
    // do with one: it must be excluded here rather than reaching `event.session` below
    // (`capture_state.session`, when present, identifies the active publication — it is not
    // the plain always-present `session` the branches below assume) or the terminal-reason
    // fallthrough at the bottom of this method (which would otherwise treat "capture_state"
    // as a `TerminalReason` a session ended with).
    if (event.t === "hello" || event.t === "capture_state" || event.t === "refused" || event.t === "start_failed") return null;
    const key = sessionKey(connectionGeneration, event.session);

    if (event.t === "begin") {
      const existing = this.#sessions.get(key);
      if (existing !== undefined) return null;
      const created: MutableSession = {
        connectionGeneration,
        session: event.session,
        status: "active",
        speakerText: new Map(),
        commits: [],
        orderingFloor: event.session_elapsed_ms ?? 0,
      };
      this.#sessions.set(key, created);
      return { action: "begin", snapshot: this.#snapshot(created) };
    }

    const state = this.#sessions.get(key) ?? this.#createImplicit(connectionGeneration, event.session);
    if (state.status !== "active") return null;

    if (event.t === "partial") {
      const previous = state.speakerText.get(event.speaker) ?? "";
      if (event.committed === previous) return null;

      const extendsPrefix = event.committed.startsWith(previous);
      const preservedPrefixLength = extendsPrefix ? previous.length : longestCommonPrefix(previous, event.committed);
      const delta = event.committed.slice(preservedPrefixLength);
      const { commitMs, unstamped } = this.#stamp(state, event.session_elapsed_ms);

      if (!extendsPrefix) this.#preserveSpeakerPrefix(state, event.speaker, preservedPrefixLength);
      if (delta.length > 0) {
        insertCommit(state.commits, {
          speaker: event.speaker,
          text: delta,
          commitMs,
          unstamped,
          sequence: this.#sequence++,
        });
      }
      state.speakerText.set(event.speaker, event.committed);
      return {
        action: extendsPrefix ? "append" : "rewrite-tail",
        delta,
        speaker: event.speaker,
        commitMs,
        unstamped,
        ...(!extendsPrefix ? { preservedPrefixLength } : {}),
        snapshot: this.#snapshot(state),
      };
    }

    if (event.t === "final") {
      const { commitMs, unstamped } = this.#stamp(state, event.session_elapsed_ms);
      state.final = {
        text: event.text,
        ...(event.speaker === undefined ? {} : { speaker: event.speaker }),
        commitMs,
        unstamped,
      };
      state.status = "terminal";
      state.terminalReason = "final";
      return { action: "replace-session", snapshot: this.#snapshot(state) };
    }

    state.status = "terminal";
    state.terminalReason = event.t;
    return { action: "terminate", snapshot: this.#snapshot(state) };
  }

  markConnectionEnded(connectionGeneration: number): TranscriptUpdate[] {
    const updates: TranscriptUpdate[] = [];
    for (const state of this.#sessions.values()) {
      if (state.connectionGeneration === connectionGeneration && state.status === "active") {
        state.status = "incomplete";
        updates.push({ action: "incomplete", snapshot: this.#snapshot(state) });
      }
    }
    return updates;
  }

  snapshots(): SessionSnapshot[] {
    return [...this.#sessions.values()].map((state) => this.#snapshot(state));
  }

  transcriptText(): string {
    return this.snapshots()
      .map((snapshot) => {
        if (snapshot.final !== undefined) return snapshot.final.text;
        return snapshot.commits
          .filter((commit) => commit.text.length > 0)
          .map((commit) => `${commit.speaker}: ${commit.text}`)
          .join("\n");
      })
      .filter((text) => text.length > 0)
      .join("\n\n");
  }

  #createImplicit(connectionGeneration: number, session: number): MutableSession {
    const key = sessionKey(connectionGeneration, session);
    const state: MutableSession = {
      connectionGeneration,
      session,
      status: "active",
      speakerText: new Map(),
      commits: [],
      orderingFloor: 0,
    };
    this.#sessions.set(key, state);
    return state;
  }

  #stamp(state: MutableSession, elapsed: number | undefined): { commitMs: number; unstamped: boolean } {
    if (elapsed !== undefined) {
      state.orderingFloor = Math.max(state.orderingFloor, elapsed);
      return { commitMs: elapsed, unstamped: false };
    }
    state.orderingFloor += 1;
    return { commitMs: state.orderingFloor, unstamped: true };
  }

  #preserveSpeakerPrefix(state: MutableSession, speaker: Speaker, prefixLength: number): void {
    // The prefix is counted in the order the words arrived. `state.commits` is in the order
    // they were said, which differs when a speaker's own timestamps step backwards.
    const kept = new Map<TranscriptCommit, TranscriptCommit>();
    let remaining = prefixLength;
    for (const commit of state.commits.filter((each) => each.speaker === speaker).sort((left, right) => left.sequence - right.sequence)) {
      if (remaining <= 0) break;
      kept.set(commit, commit.text.length <= remaining ? commit : { ...commit, text: commit.text.slice(0, remaining) });
      remaining -= commit.text.length;
    }
    const next = state.commits.flatMap((commit) => (commit.speaker === speaker ? kept.get(commit) ?? [] : commit));
    state.commits = next;
  }

  // Taken on every update, thousands of times in a long meeting, so it costs one array copy:
  // `state.commits` is already in order, and a commit is replaced when it changes, never
  // edited, so a snapshot can share them.
  #snapshot(state: MutableSession): SessionSnapshot {
    const commits = [...state.commits];
    const speakers = [...state.speakerText.entries()]
      .map(([speaker, text]) => {
        let index = commits.length - 1;
        while (index >= 0 && commits[index]!.speaker !== speaker) index -= 1;
        const latest = commits[index];
        return {
          speaker,
          text,
          commitMs: latest?.commitMs ?? 0,
          unstamped: latest?.unstamped ?? true,
        };
      })
      .sort((left, right) => left.commitMs - right.commitMs || left.speaker.localeCompare(right.speaker));
    return {
      connectionGeneration: state.connectionGeneration,
      session: state.session,
      status: state.status,
      ...(state.terminalReason === undefined ? {} : { terminalReason: state.terminalReason }),
      speakers,
      commits,
      ...(state.final === undefined ? {} : { final: { ...state.final } }),
    };
  }
}

/**
 * Keeps commits in the order they were said, then in the order they arrived. Almost always an
 * append; the two speakers' streams can be a moment out of step with each other.
 */
function insertCommit(commits: TranscriptCommit[], commit: TranscriptCommit): void {
  let index = commits.length;
  while (index > 0 && commits[index - 1]!.commitMs > commit.commitMs) index -= 1;
  commits.splice(index, 0, commit);
}

export function enhancementDelta(update: TranscriptUpdate): string {
  if (update.action === "append" && update.delta !== undefined && update.speaker !== undefined) {
    return `${update.speaker}: ${update.delta}`;
  }
  if (update.action === "rewrite-tail" && update.delta !== undefined && update.speaker !== undefined) {
    return `[correction to earlier ${update.speaker} transcript] ${update.delta}`;
  }
  if (update.action === "replace-session" && update.snapshot.final !== undefined) {
    const newTail = unsentTail(update.snapshot.final, update.snapshot.speakers);
    if (newTail.length === 0) return "";
    const speaker = update.snapshot.final.speaker ?? "merged speakers";
    return `[final correction for session ${update.snapshot.session}, already-sent prefix omitted, ${speaker}] ${newTail}`;
  }
  return "";
}

/** How many words in a row have to match before a place in the final counts as already sent. */
const ANCHOR_WORDS = 4;
/** How far ahead in what was sent the next match may be: past tidying, short of a phrase said again later. */
const LONGEST_SKIP_WORDS = 400;
/** How many words in a row settle a match further ahead than that. A phrase said twice is shorter. */
const FAR_ANCHOR_WORDS = 12;

/**
 * What the final says that the partials had not already sent. The two are not the same text:
 * the app tidies the final (filler words, punctuation, casing) and labels each turn when there
 * are two speakers. So the two are walked through together, word by word, and what is left
 * after the last words they share is new. When they can't be matched up it sends more, not
 * less: words the note taker sees twice do no harm, and words it never sees are missing from
 * the notes.
 */
function unsentTail(final: Readonly<{ text: string; speaker?: Speaker }>, sent: readonly SpeakerTranscript[]): string {
  const turns = final.speaker === undefined ? labelledTurns(final.text) : undefined;
  if (turns === undefined) {
    const said = words(final.text);
    return tailFrom(final.text, said, matchUp(said, words(sent.map((lane) => lane.text).join(" "))).next);
  }

  // The labels are translated, so nothing says which speaker each one is: take the pairing
  // under which more of the final matches.
  const labels = [...new Set(turns.map((turn) => turn.label))];
  const said = labels.map((label) => turns.filter((turn) => turn.label === label).flatMap((turn) => turn.words));
  const lanes = [words(sent[0]?.text ?? ""), words(sent[1]?.text ?? "")];
  const [first, second] = [[0, 1], [1, 0]].map((pairing) => said.map((list, index) => matchUp(list, lanes[pairing[index]!]!)));
  const matched = (pairing: readonly MatchedUp[]) => pairing.reduce((total, match) => total + match.words, 0);
  const best = matched(first!) >= matched(second!) ? first! : second!;

  const passed = labels.map(() => 0);
  return turns
    .map((turn) => {
      const speaker = labels.indexOf(turn.label);
      const alreadySent = best[speaker]!.next - passed[speaker]!;
      passed[speaker]! += turn.words.length;
      const tail = tailFrom(turn.text, turn.words, alreadySent);
      return tail.length === 0 ? "" : `${turn.label}: ${tail}`;
    })
    .filter((turn) => turn.length > 0)
    .join("\n");
}

type Turn = Readonly<{ label: string; text: string; words: readonly Word[] }>;

/** A two-speaker final's turns, one a line; undefined when it isn't laid out that way. */
function labelledTurns(text: string): readonly Turn[] | undefined {
  const turns: Turn[] = [];
  for (const line of text.split("\n").filter((each) => each.trim().length > 0)) {
    const label = /^([^:]{1,40}): /.exec(line)?.[1];
    if (label === undefined) return undefined;
    const said = line.slice(label.length + 2);
    turns.push({ label, text: said, words: words(said) });
  }
  const labels = new Set(turns.map((turn) => turn.label)).size;
  return labels === 1 || labels === 2 ? turns : undefined;
}

type Word = Readonly<{ key: string; end: number }>;

/** Scripts written without spaces count one character as a word, so a match can start inside a sentence. */
const UNSPACED = String.raw`\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}`;
const WORD = new RegExp(`[${UNSPACED}]|(?:(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}])+`, "gu");

function words(text: string): readonly Word[] {
  return [...text.matchAll(WORD)].map((match) => ({ key: match[0].toLowerCase(), end: match.index + match[0].length }));
}

type MatchedUp = Readonly<{ next: number; words: number }>;

/**
 * Walks `said` and `sent` forwards together. `next` is the first word of `said` after the last
 * place they agree. Going forwards only is what keeps a phrase said again at the end from
 * passing for the first time it was said.
 */
function matchUp(said: readonly Word[], sent: readonly Word[]): MatchedUp {
  const size = Math.min(ANCHOR_WORDS, said.length, sent.length);
  if (size === 0) return { next: 0, words: 0 };
  if (sent.length < ANCHOR_WORDS) {
    // An "okay" or two is no landmark: it can turn up anywhere in the final. It only counts
    // where it was said, at the start.
    return sent.every((word, index) => said[index]?.key === word.key) ? { next: size, words: 1 } : { next: 0, words: 0 };
  }
  const run = (list: readonly Word[], start: number) => list.slice(start, start + size).map((word) => word.key).join(" ");
  const places = new Map<string, number[]>();
  for (let start = 0; start + size <= sent.length; start += 1) {
    const key = run(sent, start);
    const found = places.get(key);
    if (found === undefined) places.set(key, [start]);
    else found.push(start);
  }
  let from = 0;
  let next = 0;
  let matched = 0;
  for (let start = 0; start + size <= said.length; start += 1) {
    const place = places.get(run(said, start))?.find((each) => each >= from
      && (each - from <= LONGEST_SKIP_WORDS || agreeFor(FAR_ANCHOR_WORDS, said, start, sent, each)));
    if (place === undefined) continue;
    from = place + 1;
    next = start + size;
    matched += 1;
  }
  return { next, words: matched };
}

function agreeFor(count: number, said: readonly Word[], start: number, sent: readonly Word[], place: number): boolean {
  for (let index = 0; index < count; index += 1) {
    const word = said[start + index];
    if (word === undefined || word.key !== sent[place + index]?.key) return false;
  }
  return true;
}

/** `text` from its word number `next` on. */
function tailFrom(text: string, list: readonly Word[], next: number): string {
  if (next <= 0) return text;
  if (next >= list.length) return "";
  return text.slice(list[next - 1]!.end).replace(/^[^\p{L}\p{N}]+/u, "");
}
