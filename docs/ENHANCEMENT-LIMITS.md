# Enhancement gates, timeouts, and limits

Every number that decides whether an enhancement pass runs, how long it may take, and what
happens to the transcript when it doesn't land. One table so the whole budget can be read at
once, because the values are split across three places and no single file shows the effective
set.

**Keep this in sync.** If you change a default in `src/config.ts`, a fallback in the
`EnhanceRunner` constructor, or a value `createEnhanceRunner` passes in `bin/shorthand-notes.ts`,
update the matching row here in the same commit. A stale table is worse than no table: these
numbers are the ones an agent reasons about without re-reading the code.

## Why the values differ by column

`EnhanceRunner`'s constructor fallbacks are library defaults for a caller that passes nothing.
The CLI overrides some of them from `DEFAULT_CONFIG` and leaves the rest alone, so the numbers
that actually run during a capture are a mix of the two. **Read the capture column, not the
constructor, when reasoning about live behaviour.**

Character counts are converted to speaking time at ~195 chars/minute, measured from a real run
(see the comment on `DEFAULT_CONFIG.thresholds`): ~40s of ordinary speech produced ~130
committed characters.

## Gates — all must pass before a pass starts

The state machine rejects requests from `running`, `expired`, or
`disabledForReadFailures` directly from those states. In `idle`, `minNewChars` and
`minIntervalMs` are the only guards. Any decline resolves without calling the agent.

| Gate | Library default | `capture --enhance` | In speech | Prevents |
| --- | --- | --- | --- | --- |
| `running` state | 1 concurrent pass | same | — | Two overlapping queries. Correctness, not tuning — a second pass would re-send a transcript the first already took |
| `disabledForReadFailures` state | after 3 failures | same | — | Repeated calls against a note that cannot be read. Never resets for the rest of the session |
| `maxDurationMs` | 4h | 4h, `HANDY_NOTES_MAX_DURATION_MS` | — | A capture left running overnight still calling the model |
| `minNewChars` | 600 | **90** | ~28s | A pass with nothing new to say |
| `minIntervalMs` | 60_000 | **25_000** | — | Passes firing back-to-back. This is the real rate bound — even a failing pass respects it. After a `busy` result with a longer `retryAfterMs`, that wait applies instead. From the second `busy` *write* in a row the wait also doubles each time, up to `MAX_BUSY_WRITE_BACKOFF_MS` (300_000, `src/agent/runner.ts`), because each one has already paid for a model call |
| empty `link` transcript | declines unless waived | same | — | A paid `link` pass that re-sends a note core has already summarised. Checked in `#runPass` after `sink.read()`, not by a machine guard, because it needs the note's current sections |

`enhanceNow()` skips the two threshold gates and honours the other four. That is what the
capture-stop pass and the standalone `enhance` command use. The empty-`link`-transcript gate
is the only one a caller may waive, and only for one call:
`enhanceNow("link", { allowEmptyTranscript: true })`. The Obsidian plugin's "Clean up this
note" command is the reason it exists.

## Bounds while a pass runs

| Bound | Library default | `capture --enhance` | `enhance` (standalone) | Covers |
| --- | --- | --- | --- | --- |
| `timeoutMs` | `DEFAULT_CONFIG.enhancement.timeoutMs` | 240_000 | 600_000 | The whole pass: sink read, both model attempts, and sink write |
| `maxTurns` | 75 | same | same | Agent tool-loop runaway. Deliberately far above legitimate vault exploration, because hitting it ends the query with no structured output and the pass loses its work entirely |
| `maxAttempts` | 2 | same | same | One corrective retry, inside the same `timeoutMs` |
| `shutdownGraceMs` | `DEFAULT_CONFIG.enhancement.shutdownGraceMs` | 12_000 | not applicable — no signal handling | Only once `capture --enhance`'s shutdown stops being graceful: SIGTERM/SIGHUP, or a second Ctrl+C. `runCapture` races this against the in-flight pass **and** the closing pass together, instead of waiting for either unbounded, so a backend that never answers cannot hold the process open for the much larger `timeoutMs` after the user has already asked it to stop; the timeout aborts whichever is running via `enhancer.stop()`. A first Ctrl+C, or a capture ending with no signal at all, still waits for the in-flight pass unbounded, same as `enhance` always does |

`HANDY_NOTES_AGENT_TIMEOUT_MS` overrides `timeoutMs` for both commands.

`running` owns an XState `after: timeoutMs` transition. Leaving `running` cancels the invoked
promise actor and passes its `AbortSignal` through `queryForSections`, so an active model query
is genuinely aborted. The bound starts before `sink.read()` and remains active through
`sink.write()`; a hung document call therefore releases the in-flight state at the deadline.
The sink interface does not accept an abort signal, so a `read()` or `write()` already in
progress can still settle later in the background. Its result is discarded and it no longer
blocks another pass. The runner checks the signal after `read()` and after the model query, so
a timed-out pass never *starts* a write; a write that began before the deadline may still commit.

## What happens to the transcript when a pass doesn't land

Failures other than `busy` retain the delta until `maxRequeuesPerDelta` is exceeded. One conclusion boundary
decides retention first, then mutates context, emits one terminal status, and constructs the
outcome, so a dropped delta cannot be reported as re-queued.

| `PassOutcome` | Cause | Reported via `onStatus` | Counts toward |
| --- | --- | --- | --- |
| `completed` | — | `finished` | — |
| `not-ready` | `minNewChars` or `minIntervalMs` | `declined` with reason `characters` or `interval`, episode-deduplicated | — |
| `in-flight` | a pass is already running | `declined` with reason `in-flight`, episode-deduplicated | — |
| `timed-out` | whole pass exceeded `timeoutMs`; invoked query aborted | `timed-out` | `maxRequeuesPerDelta` |
| `requeued` (`stale`) | the AI block changed while the pass ran | `requeued` | `maxRequeuesPerDelta` |
| `requeued` (`busy`) | note locked, a `429`, or the network down; may carry `retryAfterMs` | `requeued` | nothing (docs/CONTRACT.md §2.2); only `maxRequeuedCharacters` bounds it, by dropping the oldest transcript |
| `skipped` | invalid output, or the agent errored | `skipped` | `maxRequeuesPerDelta` |
| `failed` | read or write error, or the delta was dropped | `error`, or `disabled-for-read-failures` at the kill switch | `maxRequeuesPerDelta`, and read errors toward `maxConsecutiveReadFailures` |
| `expired` | past `maxDurationMs` | `expired`, once | — |

A `completed` outcome and its `finished` status carry `meetingStatus: { ended, reason }`, the
agent's report that the conversation has clearly concluded. It is never a limit and never fails
a pass: a missing or malformed signal reads as `ended: false`, and `reason` is flattened to one
line and cut at `MAX_MEETING_END_REASON_CHARACTERS` (200). The agent has no tools for acting on
it; the host decides, and the transcript it was judged from is untrusted, so a consumer should
offer a cancelable prompt rather than act irreversibly. The signal is meaningful in meeting mode
only; the prompt tells the model to report `ended: false` when the user is dictating alone.

A `busy` read resets `maxConsecutiveReadFailures` rather than advancing it: a target that is
merely contended will come back, and marching it into a kill switch that never resets would
disable enhancement for the rest of the session.

`EnhanceStatus` is discriminated on `kind`. Only pass-terminal variants carry `durationMs`,
measured around `queryForSections` so it is model latency rather than sink latency. Only tiered
variants carry `tier`, and only `requeued` can carry `retryAfterMs`. `onStatus` is the public
observability channel; machine inspection is a private safe projection enabled only by the
explicit `traceMachine` option and sent to `logger.info`. It never includes snapshots,
transcript text, or session ids. Supplying a logger alone reports error statuses without
turning on per-microstep tracing.

## Retry and drop limits

| Limit | Library default | `capture --enhance` | In speech | Behaviour at the limit |
| --- | --- | --- | --- | --- |
| `maxRequeuesPerDelta` | 3 | 3 (not overridden) | — | **The delta is dropped.** The outcome is `failed` and exactly one terminal `error` status reports the drop (or the disabling status when the same read failure trips the kill switch) |
| `maxRequeuedCharacters` | 20_000 | 20_000 (not overridden) | ~1h 45m | Oldest text trimmed, `[...earlier transcript dropped...]` inserted at the front |
| `maxConsecutiveReadFailures` | 3 | 3 (not overridden) | — | Enhancement disabled for the rest of the session; capture continues |
| final-pass retry ladder | `[200, 500]` ms | same | — | `runFinalEnhancementWithRetries` reissues the closing `link` pass up to twice more after a timeout or requeue, preferring the target's own `retryAfterMs` |

Once either of the first two limits has cost the notes some of the transcript,
`EnhanceRunner.state.transcriptDropped` stays true. `capture --discard-transcript` reads it: a
later pass can still succeed and the capture exit 0, and the sidecar is then the only place
those words are.

Pending transcript — text arriving while a pass is in flight — has **no cap**. In practice
the whole-pass `timeoutMs` bounds it: 240s of speech is ~780 characters, against a 20_000
limit on the re-queued half.

## Adjacent timeouts that are not part of this budget

Listed so they are not confused with the enhancement path. All in `DEFAULT_CONFIG` except
the app request timeout, which is the app's.

| Value | Default | Governs |
| --- | --- | --- |
| `reconnect.maxAttempts` / `backoffMs` | 4, `[250, 500, 1000, 2000]` | Reconnecting to the Shorthand stream |
| `GOOGLE_REQUEST_TIMEOUT_MS` | 30_000 | One Google Docs edit or token request (`src/google/docs-client.ts`) |
| `GOOGLE_READ_TIMEOUT_MS` | 60_000 | Reading a Google Doc, the whole download included. A read that gets no answer is tried once more, so it can take about twice this |
| `drainTimeoutMs` | 10_000 | Waiting for the follow-stream child on a graceful stop |
| `shutdownTimeoutMs` | 12_000 | Whole-process shutdown before force-stopping the follow-stream child. Not the bound on a stuck enhancement pass — see `enhancement.shutdownGraceMs` in the "Bounds while a pass runs" table above. |
| `sidecarFlushIntervalMs` | 250 | Transcript sidecar write batching. One more interval per 64 KB already in the file, up to 5 s, because each write rewrites all of it (`src/note/sidecar.ts`) |
| app request timeout | 15 min | One `http.fetch` or `ws.open` on the app request socket, **enforced by the Shorthand app**. `ShorthandAppClient` mirrors it so a connected-but-silent app cannot leave a promise pending forever. It sits outside `timeoutMs`: a pass whose provider call is still in flight is abandoned by the runner's own deadline long before this one fires, and this exists only to bound a request no runner is waiting on. Not configurable from core — the app is the enforcer. |
| `DEFAULT_ACP_TIMEOUT_MS` | 60_000 | One ACP handshake request (`src/agent/acp-client.ts`). A prompt is bounded by the pass's own `timeoutMs` instead; this applies to it only for a caller that passes no signal |

## Known sharp edges

Recorded here so a future change is a decision and not a surprise.

- **Sink cancellation remains cooperative outside the runner contract.** The state-machine
  deadline releases the pass slot and discards a late sink result, but `NoteSink.read()` and
  `write()` do not accept an `AbortSignal`. A provider with no cancellation of its own may keep
  an already-started operation alive in the background. Signal checks prevent a late read or
  model result from initiating a write; a write started before the deadline may still commit.
- **XState timers are referenced.** Unlike the deleted hand-rolled tick timer, which called
  `unref()`, XState's default clock keeps Node alive. `idle.waiting` owns the interval and
  duration `after` timers; `running` owns the whole-pass timeout and a duration timer. Calling
  `stopLiveTicks()` permanently latches automatic ticks off and leaves `idle.waiting`, but it
  deliberately does not interrupt an active pass. Embedders must call `stop()` when finished:
  it stops the actor, cancels every state-owned timer, aborts an invoked pass, resolves an
  outstanding pass as `failed`, and resolves all `waitForIdle()` callers. Both CLI commands do
  this in `finally`, including when earlier teardown fails.
- **A timed-out first Claude pass does not bootstrap the resumable session.** Its server-side
  session id arrives, if at all, after the conclusion boundary has committed. The next pass
  starts a fresh session rather than adopting late state outside that single boundary.
