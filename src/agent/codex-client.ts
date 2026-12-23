import { accessSync, constants, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { copyFile, cp, link, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { Codex, type ModelReasoningEffort } from "@openai/codex-sdk";
import { shorthandConfigDirectory } from "../config.js";
import { AgentQueryError, type AgentClient, type AgentQueryRequest, type AgentQueryResponse } from "./contract.js";

type CodexEvent = Record<string, unknown>;

/**
 * The known-good reasoning efforts for the npm SDK version this package is built against.
 * Kept as the synchronous type-guard for validating a stored setting when no catalog can be
 * awaited; it is not the type of `CodexAgentClientOptions.modelReasoningEffort` (see that
 * field's comment and catalog.ts's `AgentModel.efforts` for why).
 */
export const CODEX_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const satisfies readonly ModelReasoningEffort[];
export type CodexReasoningEffort = typeof CODEX_REASONING_EFFORTS[number];

export type CodexAgentClientOptions = Readonly<{
  codexPathOverride?: string;
  apiKey?: string;
  /**
   * Where the user's own Codex installation keeps `auth.json`. Injectable so tests can point
   * at a fixture: the auth-linking path is the security-relevant one, and covering it against
   * the developer's real `~/.codex` would mean reading — and hard-linking — live credentials
   * on every test run. Defaults to the ambient `CODEX_HOME`, then `~/.codex`.
   */
  ambientCodexHome?: string;
  /**
   * Model slug for the child. Optional because there is no defensible default to hardcode
   * here; see the pinning comment in #threadOptions for what an unset value inherits.
   */
  model?: string;
  /**
   * Plain `string`, not `CodexReasoningEffort`: the value offered to a caller comes from
   * `AgentModel.efforts` in catalog.ts, read from the live Codex app-server at runtime, which
   * can list an effort the pinned npm SDK's `ModelReasoningEffort` union does not yet know
   * about. Narrowing this to `CodexReasoningEffort` would make a runtime-valid,
   * catalog-offered choice a type error. See the cast onto the SDK's own
   * `modelReasoningEffort?: ModelReasoningEffort` in `#threadOptions` for where that gap is
   * closed instead.
   */
  modelReasoningEffort?: string;
  /** Preserve a credential-free local transcript archive after disposal. Defaults to false. */
  retainSessionHistory?: boolean;
  /** Destination root for retained transcript archives. Primarily injectable for tests. */
  retainedSessionsDirectory?: string;
  /**
   * API endpoint for the child, re-supplying what the isolated CODEX_HOME threw away.
   * `openai_base_url` lives in the discarded `config.toml` like everything else, so a user
   * who pointed Codex at a compliance-mandated endpoint would otherwise have transcript
   * content sent to the public default instead, silently and with nothing to notice it by.
   * Only the endpoint can be restored this way: a full `model_providers.<id>` table (wire
   * API, custom headers, its own auth env var) has no typed SDK equivalent.
   */
  baseUrl?: string;
}>;

export class CodexAgentClient implements AgentClient {
  /**
   * Codex has built-in filesystem tools that cannot be allowlisted per turn. The client
   * therefore never receives vault context, always uses a scratch working directory, and gives
   * the child an isolated CODEX_HOME so operator MCP configuration cannot add a separate
   * unsandboxed path back into the vault. See docs/DESIGN.md's exact boundary.
   */
  readonly supportsVaultTools = false;

  readonly #options: CodexAgentClientOptions;
  #codex: Codex | undefined;
  #runtimeDirs: Promise<Readonly<{ root: string; workingDirectory: string; codexHome: string }>> | undefined;
  #cleanupRegistered = false;
  // Every root #ensureRuntimeDirs has ever mkdtemp'd for this client, not just the current
  // one: a build that fails and is retried (see the .catch below) leaves its root behind with
  // real mkdir'd state in it, and #runtimeDirs moves on to a fresh one on the next call. A
  // single "current root" field would make that first root invisible to both the exit handler
  // and dispose() the moment the retry's root replaced it, orphaning it — caught by the
  // temp-dir count still not reaching zero after adding dispose() and its own test coverage.
  #runtimeRoots: string[] = [];
  readonly #sessionRoots = new Set<string>();

  constructor(options: CodexAgentClientOptions = {}) {
    this.#options = options;
  }

  async query(request: AgentQueryRequest): Promise<AgentQueryResponse> {
    if (request.signal?.aborted === true) throw new AgentQueryError("Agent query aborted.");
    const { root, workingDirectory, codexHome } = await this.#ensureRuntimeDirs();
    const codex = this.#ensureCodex(request.systemPrompt, codexHome, root);
    const threadOptions = {
      // Always the scratch directory this client owns, never request.cwd: this backend is
      // never handed vault content (supportsVaultTools = false), and this field is not read
      // from `request` at all, so nothing can wire a vault path through here by accident.
      workingDirectory,
      skipGitRepoCheck: true,
      sandboxMode: "read-only" as const,
      approvalPolicy: "never" as const,
      // Web search is the one tool that reaches the internet without going through the OS
      // sandbox at all — the model asks the server for it — so `sandboxMode: "read-only"`
      // does nothing about it. Left unset it takes whatever the CLI defaults to, which is
      // the same mistake as leaving MCP to an inherited default: this agent reads untrusted
      // transcript text, and a search tool turns injected text into an outbound channel.
      // A user's own `web_search = "disabled"` cannot be relied on either, since the
      // isolated CODEX_HOME discards it along with the rest of config.toml.
      webSearchMode: "disabled" as const,
      // Inert while the sandbox is read-only: the SDK maps this to
      // `sandbox_workspace_write.network_access`, which only governs the workspace-write
      // sandbox. Pinned anyway so that widening sandboxMode later is a decision about writes
      // and not a silent grant of outbound network to a transcript-reading agent.
      networkAccessEnabled: false,
      // Pinned per thread because an isolated CODEX_HOME discards the whole of the user's
      // config.toml, not just its MCP table: a live isolated run was observed silently
      // switching to a different model with reasoning effort "none", since the config that
      // selected them never loaded. Passed through only when the caller supplies it — an
      // unset model inherits whatever the installed Codex CLI defaults to, which is
      // version-dependent and can change under a user who never changed anything.
      ...(this.#options.model === undefined ? {} : { model: this.#options.model }),
      // Cast, not a narrowed type on CodexAgentClientOptions.modelReasoningEffort: the SDK's
      // own field is typed `ModelReasoningEffort`, a snapshot of what the pinned npm SDK
      // version knew about when it was published. `this.#options.modelReasoningEffort` can be
      // a value the live Codex app-server reported through catalog.ts's AgentModel.efforts
      // that this snapshot has not caught up to yet — the CLI is a separately-versioned binary
      // resolved from PATH (docs/DESIGN.md). Rejecting it here (by keeping the field typed
      // `ModelReasoningEffort`) would make a value the CLI just told the caller it accepts
      // unusable; passing it through and letting the CLI itself reject an actually-bad value
      // trades a compile-time refusal for a runtime one the existing turn.failed/error path
      // already surfaces, which is the smaller failure mode.
      ...(this.#options.modelReasoningEffort === undefined
        ? {}
        : { modelReasoningEffort: this.#options.modelReasoningEffort as ModelReasoningEffort }),
      // request.tools is deliberately never read into this object: Codex has no per-thread
      // allowlist. The isolated CODEX_HOME is what actually narrows the tool surface; neither
      // it nor the exec pins turn the remaining built-ins into Claude's tools: [] shape.
    };
    const thread = typeof request.sessionId === "string" && request.sessionId.length > 0
      ? codex.resumeThread(request.sessionId, threadOptions)
      : codex.startThread(threadOptions);
    const turnOptions = {
      outputSchema: request.outputSchema,
      // The SDK forwards this straight into child_process.spawn's own `signal`, so this is real
      // cancellation, not cooperative — unlike ClaudeAgentClient, which has to call
      // stream.interrupt() from an abort listener because the Agent SDK has no signal option.
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
    // runStreamed() resolves to { events: AsyncGenerator<ThreadEvent> } — the resolved value
    // is not itself async-iterable, unlike the Claude Agent SDK's query() stream.
    const { events } = await thread.runStreamed(request.prompt, turnOptions);
    let sessionId: string | undefined;
    let structuredOutput: unknown;
    let diagnostics: string[] = [];
    let sawAgentMessage = false;
    let lastError: string | undefined;
    for await (const rawEvent of events) {
      const event = rawEvent as CodexEvent;
      // The session id is stable for the life of the stream: capture it off the first
      // thread.started message seen and never overwrite it on later messages.
      if (sessionId === undefined && event.type === "thread.started" && typeof event.thread_id === "string") {
        sessionId = event.thread_id;
        this.#sessionRoots.add(root);
      }
      // TurnCompletedEvent carries only token usage, not the answer. The answer is an
      // item.completed event wrapping an agent_message item; other item types (shell exec,
      // file changes, MCP tool calls) can appear in the same stream and must be ignored here.
      if (event.type === "item.completed") {
        const item = event.item as CodexEvent | undefined;
        if (item?.type === "agent_message" && typeof item.text === "string") {
          sawAgentMessage = true;
          // outputSchema is meant to be hard-enforced at the API level, so `text` should
          // always be valid JSON here — but "should always be" is exactly what this
          // project's own "do not assume, empirically test" principle distrusts. A parse
          // failure is treated as an invalid pass (structuredOutput left undefined,
          // diagnostics carried for the corrective retry in queryForSections), the same way
          // ClaudeAgentClient's schema-exhaustion path is — not thrown, which would skip the
          // corrective retry entirely.
          try {
            structuredOutput = JSON.parse(item.text);
          } catch {
            diagnostics = [`Codex agent_message text was not valid JSON: ${item.text.slice(0, 200)}`];
          }
        }
      }
      // Not fatal by itself: Codex reports each retry of a dropped connection as an `error`
      // ("Reconnecting... 2/5") and then carries on. A turn it gives up on ends in
      // `turn.failed`, or in a stream with no answer, which is reported with this below.
      if (event.type === "error") lastError = turnFailureMessage(event);
      if (event.type === "turn.failed") throw new AgentQueryError(turnFailureMessage(event));
    }
    if (!sawAgentMessage && lastError !== undefined) throw new AgentQueryError(lastError);
    if (sessionId === undefined) throw new Error("Codex SDK returned no thread id.");
    if (!sawAgentMessage) throw new AgentQueryError("Codex SDK stream ended without an agent message.");
    return { structuredOutput, sessionId, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  }

  #ensureCodex(systemPrompt: string, codexHome: string, root: string): Codex {
    // Lazy: CodexOptions.config (which carries model_instructions_file, replacing Codex's default
    // system prompt — see docs/superpowers/specs/2026-08-25-codex-agent-backend-design.md) is
    // constructor-level, not per-thread, so the Codex instance can't be built until the first
    // call's systemPrompt is known. Built once and reused after that, which relies on
    // request.systemPrompt being identical across every call on one client instance — already
    // true today (EnhanceRunnerOptions.guidance is fixed at construction — see AGENTS.md "the
    // enhancement prompt is split, deliberately"). If that ever stops being true, this
    // silently keeps serving the FIRST call's instructions to every later call.
    //
    // The prompt is delivered as a file because `model_instructions_file` is the key the Codex
    // CLI honours as a replacement for its built-in instructions. This code previously set
    // `base_instructions`, which the CLI's config schema does not have: it was silently ignored,
    // so the injection guard in the system prompt never reached the model, which instead got
    // Codex's default "You are Codex" prompt (confirmed by capturing requests against a mock
    // Responses endpoint on codex 0.149.1 and 0.160.0). `developer_instructions` is read too but
    // is appended after the default prompt rather than replacing it, so it is not used.
    const instructionsFile = join(root, "instructions.md");
    if (this.#codex === undefined) {
      writeFileSync(instructionsFile, systemPrompt, "utf8");
    }
    this.#codex ??= new Codex({
      ...(this.#options.codexPathOverride === undefined ? {} : { codexPathOverride: this.#options.codexPathOverride }),
      ...(this.#options.apiKey === undefined ? {} : { apiKey: this.#options.apiKey }),
      ...(this.#options.baseUrl === undefined ? {} : { baseUrl: this.#options.baseUrl }),
      // Codex merges `--config mcp_servers={}` into the ambient table, so named child servers
      // survive that override and still connect. CODEX_HOME changes the config discovery root;
      // passing it through CodexOptions.env is intentional because the SDK then replaces the
      // child's environment instead of implicitly inheriting the operator's original value.
      env: isolatedCodexEnvironment(codexHome),
      config: {
        model_instructions_file: instructionsFile,
        // Multi-agent tools stay reachable on current models even with features.multi_agent
        // off, because the model catalog sets multi_agent_version per model. That flag only
        // removes the agent tool_search on some models. agents.enabled is the documented switch
        // that removes the whole collaboration namespace (spawn_agent, send_message, ...), so
        // both are pinned.
        agents: { enabled: false },
        // Defence in depth, explicitly NOT a boundary. A turn run this way does report that it
        // has no shell-command tool, but that proves nothing about what it can execute: with
        // both of these disabled under sandboxMode "read-only", a live probe still ran a shell
        // command by calling out to an operator MCP server (`node_repl`), because Codex does
        // not apply sandboxMode to MCP tools at all. The isolated CODEX_HOME above is the
        // boundary that closes that path; these flags only remove the direct routes.
        //
        // Both shell_tool and unified_exec are needed, and both default to enabled: `codex
        // features list` reports them as separate stable flags, so pinning shell_tool alone
        // leaves a second exec tool switched on and makes the probe above describe a stricter
        // configuration than the one this code creates.
        //
        // apps: false closes a gap the isolated CODEX_HOME does NOT close by itself, confirmed
        // by controlled A/B against this same isolation: with features.apps left at its default
        // (stable, true), a prompt that asked the agent to actually call the tool (not describe
        // it) reached `mcp: codex_apps/codex_document_control.list_document_sessions
        // (completed)` and returned a real structured result; with `-c features.apps=false` the
        // identical call returned NO_SUCH_TOOL. So the isolated home removes
        // operator-configured MCP servers but not Codex's own first-party `codex_apps` MCP
        // surface — an earlier enumeration under that surface found tools reaching site
        // databases (`sites_read_database_table_rows`), live environment variables
        // (`sites_get_environment_variables`, `sites_update_environment_variables`), and
        // deployments (`sites_deploy_site_version`). Do not delete this flag as redundant with
        // the isolated home: the isolated home was already in place when that surface was
        // reachable.
        //
        // browser_use / browser_use_external / browser_use_full_cdp_access: false is
        // defence-in-depth pinned on a source read of the installed @openai/codex-sdk typings,
        // not a live A/B the way apps above is — treat its evidence as weaker until it is
        // exercised live. A browser tool is outbound network reachable by injected transcript
        // text, the same class of gap the MCP surface was, and `sandboxMode: "read-only"`
        // does not cover it. The webSearchMode/networkAccessEnabled thread pins above do not
        // cover it either: reading node_modules/@openai/codex-sdk/dist/index.js shows they
        // emit `--config web_search=...` and `--config
        // sandbox_workspace_write.network_access=...`, two config keys unrelated to
        // `features.browser_use*`, which `codex features list` reports as separate stable
        // flags defaulting to enabled.
        //
        // multi_agent, goals: sub-agents and persisted goals with automatic continuation let
        // injected transcript text drive further turns (see agents.enabled above). goals exposes
        // create_goal/get_goal/update_goal as ordinary function tools on current models (observed
        // on codex 0.160 with gpt-5.5), so nothing about them depends on code mode being on.
        //
        // computer_use, in_app_browser, plugins, remote_plugin: stable and on by default. Not
        // reachable under API-key auth in a captured request, but unverified under ChatGPT auth,
        // which is the default path here (the ambient auth.json is linked in). Pinned as
        // defence in depth. Plugins bundle MCP servers, apps and hooks, and the isolated
        // CODEX_HOME does not isolate user-level ~/.agents.
        //
        // image_generation, memories, hooks: not reachable today (no tool under API-key auth;
        // memories off by default; hooks are lifecycle commands, not model-callable). Pinned
        // because a default can flip and hooks run commands.
        //
        // view_image can read any local image into the model context, from where it could leak
        // into note output. apply_patch is left to sandboxMode "read-only", which blocks writes.
        //
        // skill_mcp_dependency_install: a skill can declare MCP server dependencies, and Codex
        // installs them when the skill is used. Skills are reachable from injected transcript
        // text (see skills.include_instructions below), so this would let that text add an MCP
        // server to the session. Not exercised live; pinned because it is stable and defaults on.
        //
        // tool_suggest: surfaces a tool that offers to install or enable connectors and plugins,
        // i.e. a route from model output to new capabilities. Stable and on by default.
        //
        // in_app_local_automation, realtime_conversation, code_mode_host: stable and on by
        // default, none reachable through `codex exec` today. Pinned as defence in depth for the
        // same reason as computer_use and in_app_browser: they are first-party surfaces that do
        // not go through the isolated CODEX_HOME, and a default can flip. code_mode_host
        // controls whether code mode, which can call other tools from inside a script, is
        // hosted at all.
        features: {
          multi_agent: false,
          goals: false,
          computer_use: false,
          in_app_browser: false,
          plugins: false,
          remote_plugin: false,
          image_generation: false,
          memories: false,
          hooks: false,
          view_image: false,
          shell_tool: false,
          unified_exec: false,
          apps: false,
          browser_use: false,
          browser_use_external: false,
          browser_use_full_cdp_access: false,
          skill_mcp_dependency_install: false,
          tool_suggest: false,
          in_app_local_automation: false,
          realtime_conversation: false,
          code_mode_host: false,
        },
        // Removes the available-skills listing from every request. It does NOT stop skills
        // being pulled into context: a `$<skill-name>` in the prompt, which here is untrusted
        // transcript text, still injects that skill's SKILL.md, from ~/.agents/skills (not hidden
        // by the isolated CODEX_HOME) and from the working directory's .agents/skills. Checked
        // against codex 0.160 with a mock Responses endpoint: no documented switch turns off
        // mention resolution. skills.config entries disable one skill by name or path, so they
        // cannot cover skills this code does not know about; skills.bundled.enabled=false,
        // features.skill_search=false, features.mentions_v2=false,
        // features.skip_host_skill_discovery=true and skills.max_context_tokens each left the
        // injection in place, and max_context_tokens rejects 0.
        skills: { include_instructions: false },
      },
    });
    return this.#codex;
  }

  #ensureRuntimeDirs(): Promise<Readonly<{ root: string; workingDirectory: string; codexHome: string }>> {
    this.#runtimeDirs ??= mkdtemp(join(tmpdir(), "shorthand-codex-"))
      .then(async (root) => {
        // Recorded and registered the moment the root exists, before any fallible auth work
        // below: a probe proved that registering cleanup only after a successful auth link
        // left two compounding failures when the link threw instead — the root was never
        // handed to the exit handler, so it leaked forever, and the rejected promise stayed
        // cached in #runtimeDirs (see the .catch below), so every later query() failed the
        // same way permanently. Neither depends on the auth step succeeding.
        this.#runtimeRoots.push(root);
        this.#registerCleanup();
        const workingDirectory = join(root, "work");
        const codexHome = join(root, "home");
        await Promise.all([mkdir(workingDirectory), mkdir(codexHome)]);
        if (this.#options.apiKey === undefined) {
          await linkAmbientCodexAuth(resolveAmbientCodexHome(this.#options.ambientCodexHome), codexHome);
        }
        return { root, workingDirectory, codexHome };
      })
      .catch((error: unknown) => {
        // A rejected promise cached by the `??=` above would fail every subsequent query()
        // identically forever, even for a transient failure (a momentary permission error on
        // the auth link, a full disk on mkdir) that would very plausibly succeed on retry.
        // Clearing the cache lets the next #ensureRuntimeDirs() build a fresh root instead of
        // replaying a dead promise. The root already pushed to #runtimeRoots above is
        // deliberately left there: it may hold partial state (mkdir'd work/home dirs, maybe a
        // copied auth.json), and #registerCleanup/#runtimeRoots — not this field — are what
        // will eventually clean it up, whether or not the retry succeeds.
        this.#runtimeDirs = undefined;
        throw error;
      });
    return this.#runtimeDirs;
  }

  #registerCleanup(): void {
    if (this.#cleanupRegistered) return;
    this.#cleanupRegistered = true;
    // `exit` handlers must run synchronously, so async `rm` cannot be awaited here — this is
    // best-effort only, matching "reused for the life of the instance" in the design doc. A
    // hard kill (SIGKILL) skips it entirely, same as any other exit-handler cleanup in Node.
    // Registered before the auth step runs (see #ensureRuntimeDirs), so this is also what
    // removes a copy-fallback duplicate of auth.json on any graceful exit, including one that
    // races a rejected auth link — only a SIGKILL leaves that duplicate on disk. Reads
    // #runtimeRoots live at exit time (not a snapshot taken here), so every root the client
    // accumulated by then — including ones from a failed attempt that was retried — is swept,
    // not just whichever one was current when this handler was registered.
    process.once("exit", () => {
      for (const root of this.#runtimeRoots) {
        try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    });
  }

  /**
   * Removes every runtime root this client has ever created (scratch working directories,
   * isolated CODEX_HOMEs, and any auth.json copies inside them) without waiting for process
   * exit. The `exit` handler above is a production backstop, not a substitute: it never fires
   * under bun's test runner, so without this, every test that calls query() leaks a
   * "shorthand-codex-*" directory under the OS temp dir for the life of the machine, not just
   * the test run. A no-op if query() was never called (no root was ever created). Clears
   * #runtimeDirs too, so a query() after dispose() rebuilds rather than reusing handles into
   * directories this just removed.
   */
  async dispose(): Promise<void> {
    if (this.#runtimeDirs !== undefined) {
      // Wait out an in-flight or rejected build first: removing a root out from under a
      // concurrent mkdir/link would race the very directory it is creating.
      await this.#runtimeDirs.catch(() => undefined);
      this.#runtimeDirs = undefined;
    }
    this.#codex = undefined;
    const roots = this.#runtimeRoots.splice(0);
    await Promise.all(roots.map(async (root) => {
      if (this.#options.retainSessionHistory === true && this.#sessionRoots.has(root)) {
        await archiveCodexSession(
          root,
          this.#options.retainedSessionsDirectory
            ?? join(shorthandConfigDirectory(), "agent-sessions", "codex"),
        );
      } else {
        await rm(root, { recursive: true, force: true });
      }
      this.#sessionRoots.delete(root);
    }));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

async function archiveCodexSession(root: string, archiveRoot: string): Promise<void> {
  const codexHome = join(root, "home");
  // auth.json may be a second name for the user's ambient credential or a cross-volume copy.
  // Unlink it before anything becomes durable; neither form belongs in session history.
  await rm(join(codexHome, "auth.json"), { force: true });
  await rm(join(root, "work"), { recursive: true, force: true });
  await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
  const destination = join(archiveRoot, `session-${randomUUID()}`);
  try {
    await rename(codexHome, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    // OS temp and the user's config directory are commonly on different volumes on Windows.
    // Node's rename cannot cross that boundary, so copy the already-sanitized home and remove
    // the source only after the copy completes.
    try {
      await cp(codexHome, destination, { recursive: true, errorOnExist: true, force: false });
      await rm(codexHome, { recursive: true, force: true });
    } catch (copyError) {
      await rm(destination, { recursive: true, force: true });
      throw copyError;
    }
  }
  await rm(root, { recursive: true, force: true });
}

function isolatedCodexEnvironment(codexHome: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== "CODEX_HOME" && value !== undefined) environment[key] = value;
  }
  environment.CODEX_HOME = codexHome;
  return environment;
}

/**
 * Where the user's own Codex login lives. Exported for the tests that pin this precedence
 * without opening any of the paths, and deliberately kept out of `src/index.ts`: consumers
 * configure this through `CodexAgentClientOptions.ambientCodexHome`, not by resolving it
 * themselves.
 */
export function resolveAmbientCodexHome(
  override?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (override !== undefined && override.length > 0) return override;
  // Windows environment lookups are case-insensitive, so `codex_home` set in a shell profile
  // reaches the child as CODEX_HOME and must be found here too; Node's process.env exposes
  // whatever casing was set.
  const configured = Object.entries(environment)
    .find(([key, value]) => key.toUpperCase() === "CODEX_HOME" && value !== undefined && value.length > 0)?.[1];
  return configured ?? join(homedir(), ".codex");
}

async function linkAmbientCodexAuth(ambientHome: string, isolatedHome: string): Promise<void> {
  // Authentication and configuration share one discovery root: CODEX_HOME is the only path
  // Codex reads either from, so isolating config necessarily orphans auth and the login has to
  // be brought across deliberately. Bringing across auth.json alone leaves config.toml, skills
  // and MCP servers behind, which is the point of the isolated home.
  const target = join(ambientHome, "auth.json");
  const destination = join(isolatedHome, "auth.json");
  let source: string;
  try {
    // fs.link operates on the directory entry, not the file it points to: it does not follow
    // symlinks. A dotfile-managed `auth.json -> ../dotfiles/codex-auth.json` (a relative
    // target, the ordinary shape for a dotfiles repo) would otherwise get hardlinked as a
    // second symlink with the same relative target, landing in a different directory
    // (isolatedHome, not ambientHome) where that relative path does not resolve — Codex then
    // reports "not logged in" with nothing to explain why. realpath resolves through any such
    // symlink up front, so link() below always sees a real file. copyFile does not have this
    // problem (it follows symlinks itself), which is why the same input previously worked
    // cross-volume and failed same-volume.
    source = await realpath(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // No ambient auth.json is normal, not a fault: the user may be supplying an API key through
    // the environment, or may never have run `codex login`. The CLI's own unauthenticated
    // failure says so far better than anything raised from here. ENOTDIR lands here too: an
    // ambient CODEX_HOME that itself resolves to a file (not a directory) makes `join(ambientHome,
    // "auth.json")` invalid in the same "nothing to log in with" way, not a fault worth crashing
    // the backend over.
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw error;
  }
  try {
    // A second name for the same file, not a second copy of it. Two consequences, both wanted
    // as long as this holds: live OAuth credentials are never duplicated on disk, and a token
    // Codex rotates mid-run is written through to the user's own auth.json instead of dying
    // with the scratch directory — leaving the user logged out of a CLI they never touched.
    // This rests on Codex rewriting auth.json in place rather than writing a temp file and
    // renaming over it, which would break the link silently. Verified against the real CLI on
    // the `codex login --with-api-key` write path only; the OAuth refresh write path was not
    // exercised directly, so treat the write-through property as unconfirmed there until it is.
    await link(source, destination);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Hard links need both names on one volume (EXDEV) and, on some filesystems and mount
    // options, the privilege to create them (EPERM/EACCES). ENOTSUP/EOPNOTSUPP/EINVAL cover
    // volumes that cannot hardlink at all regardless of privilege — exFAT, FAT32, and some
    // SMB/FUSE mounts — where the copy fallback below still works. Anything else is a real
    // fault and must not be papered over by silently doing something weaker.
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES"
      && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EINVAL") throw error;
  }
  try {
    // This fallback re-introduces exactly what the link avoids: a duplicate of live credentials
    // on disk, and a rotated token discarded with the scratch directory. It is reached when the
    // OS temp directory and the user's home sit on different volumes, which is ordinary on
    // Windows and on Linux with a tmpfs /tmp. The duplicate is removed by the best-effort exit
    // cleanup in #registerCleanup, which a SIGKILL skips.
    await copyFile(source, destination);
  } catch (error) {
    // Not dead code: realpath above already proved `source` existed, but a concurrent `codex
    // login` or `codex logout` can unlink it between that check and this copy. Treated the same
    // as the ENOENT case above — a benign timing loss, not a fault to crash the backend over.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function turnFailureMessage(event: CodexEvent): string {
  const error = event.error;
  if (error !== null && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return typeof event.message === "string" ? event.message : `Codex SDK turn failed (${String(event.type)}).`;
}

/**
 * An absolute path to a spawnable Codex executable, or `undefined` when none was found.
 *
 * The PATH search here is not a convenience: nothing downstream performs one. The SDK's
 * `findCodexPath()` is `require.resolve("@openai/codex/package.json")` or throw, and the only
 * other PATH-aware code in `@openai/codex-sdk` (`prependPathDirs`) *writes* the child's PATH
 * rather than searching it. So an unconfigured caller with a perfectly good `codex` on PATH
 * previously got a backend that could not start at all — and the npm lookup that would have
 * saved it is exactly the one that fails in the Obsidian plugin, whose bundled `main.js` is
 * deployed away from `node_modules`. `spawn` does search PATH, and the SDK spawns whatever
 * `executablePath` it is handed, so resolving the path here is what makes the backend work
 * without configuration.
 *
 * Unconfigured order: PATH -> the native Windows installer's conventional location -> the real
 * binary behind an npm global shim. Codex used to stop at PATH and hand back `undefined`, unlike
 * {@link detectClaudeExecutable}'s own conventional-location fallback — leaving Codex the only
 * backend with no recovery when PATH search misses, which turns into "Install the Codex CLI" for
 * an operator who already has. See {@link findConventionalCodexInstall} and
 * {@link findCodexBehindNpmShim} for why each is necessary and exactly what it does not cover.
 */
export function detectCodexExecutable(
  override?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = override ?? environment.SHORTHAND_CODEX_EXE;
  if (configured !== undefined && configured.length > 0) {
    // A bare command name is not a path, and `resolve()` destroys it: `resolve("codex")` is
    // `<cwd>/codex`, a file that does not exist, turning the one input that would have worked
    // into one that cannot. Only something already shaped like a path gets resolved.
    if (isAbsolute(configured) || basename(configured) !== configured) return resolve(configured);
    // Handed back verbatim when the PATH search comes up empty, never downgraded to
    // `undefined`: undefined sends the SDK to its own npm lookup, which would silently run a
    // different Codex than the one the operator named — or throw with no mention of the name.
    // The conventional-location and npm-shim fallbacks below deliberately do not apply here: the
    // operator named something specific, and guessing a different Codex out from under them
    // would be worse than the clear ENOENT this verbatim name produces.
    return searchPathForExecutable(configured, environment) ?? configured;
  }
  return (
    searchPathForExecutable("codex", environment) ??
    findConventionalCodexInstall(environment) ??
    findCodexBehindNpmShim(environment)
  );
}

/**
 * First match in PATH order, so the operator's own PATH precedence decides which Codex runs.
 * Reads PATH out of `environment` rather than `process.env` so the parameter stays honest.
 */
function searchPathForExecutable(command: string, environment: NodeJS.ProcessEnv): string | undefined {
  // Windows environment lookups are case-insensitive and the variable is conventionally spelled
  // `Path` there, while Node's process.env exposes whatever casing the OS handed over. Same
  // scan as resolveAmbientCodexHome does for CODEX_HOME, for the same reason.
  const searchPath = Object.entries(environment)
    .find(([key, value]) => key.toUpperCase() === "PATH" && value !== undefined && value.length > 0)?.[1];
  if (searchPath === undefined) return undefined;
  // Only a real `.exe` is returned on Windows. The npm-generated `codex`, `codex.cmd` and
  // `codex.ps1` shims also sit on PATH, and none of them is an image CreateProcess can run:
  // `spawnSync("codex.cmd", ...)` fails with EINVAL, because the SDK spawns without
  // `shell: true`. Returning a shim would therefore convert a working install into a failure at
  // the first enhancement pass, hours after the setup that caused it. PATHEXT is deliberately
  // not consulted for the same reason — every extension it lists other than `.exe` names one of
  // those wrapper formats.
  const fileName = process.platform === "win32" && !command.toLowerCase().endsWith(".exe")
    ? `${command}.exe`
    : command;
  for (const directory of searchPath.split(delimiter)) {
    if (directory.length === 0) continue;
    const candidate = join(directory, fileName);
    if (isSpawnableFile(candidate)) return resolve(candidate);
  }
  return undefined;
}

function isSpawnableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    // On POSIX any file at all can sit in a PATH directory, so the execute bit is the only
    // thing separating the binary from a stray README; Windows has no such bit, and the `.exe`
    // requirement above stands in for it.
    if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    // A missing candidate is the ordinary case — this runs once per PATH directory — and a
    // permission error on one directory must not abort the walk over the rest.
    return false;
  }
}

/**
 * The native Windows installer's fixed location, tried when PATH search misses. Mirrors
 * {@link detectClaudeExecutable}'s own conventional-location fallback: a PATH miss is not proof
 * Codex is missing, only that this process's PATH does not carry it — a GUI-launched process
 * (Obsidian, VS Code) does not always inherit a PATH change the installer made to the registry
 * after that process started.
 *
 * Reads LOCALAPPDATA out of `environment` rather than `process.env`, same as
 * {@link detectClaudeExecutable} reads USERPROFILE, so this branch is reachable from a test
 * without touching the real install. Deliberately does not fall back further to a
 * home-directory derivation the way `detectShorthandExecutable`'s conventional-location search
 * does when its own environment var is absent: that further fallback reaches the real user
 * profile on any machine that has one, which is exactly what made that function's not-found
 * tests undeterministic — see `detectShorthandExecutable` in `src/config.ts` and the `fileExists`
 * parameter its own doc comment explains was added to escape that exact problem.
 * Treating "LOCALAPPDATA absent" as "skip this probe" keeps this one suppressible through
 * `environment` alone, with no filesystem stub required.
 *
 * No POSIX equivalent: Homebrew and `/usr/local/bin` installs are already on PATH by
 * convention, so a POSIX PATH miss is real evidence of absence rather than a registry-sync gap,
 * and there is no separate documented native-installer location on POSIX to probe instead.
 */
function findConventionalCodexInstall(environment: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== "win32") return undefined;
  const localAppData = environment.LOCALAPPDATA;
  if (localAppData === undefined || localAppData.length === 0) return undefined;
  const candidate = join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
  return isSpawnableFile(candidate) ? resolve(candidate) : undefined;
}

/**
 * The other real Windows install: `npm i -g @openai/codex`, the command Codex's own docs give.
 * It leaves only `codex`, `codex.cmd` and `codex.ps1` on PATH — `searchPathForExecutable`
 * correctly refuses all three, see its own comment — while the real binary sits behind an
 * optional platform dependency that previously only `@openai/codex`'s own `bin/codex.js`
 * launcher knew how to find. POSIX does not need this: npm's POSIX shim is a real symlink to an
 * executable shebang script, which `searchPathForExecutable`'s PATH scan already accepts on its
 * own — this whole function is a Windows-only gap.
 */
function findCodexBehindNpmShim(environment: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== "win32") return undefined;
  for (const directory of (environment.PATH ?? "").split(delimiter)) {
    if (directory.length === 0) continue;
    // `.cmd` specifically: npm always writes it alongside `codex` and `codex.ps1` for a Windows
    // bin entry, so its presence alone reliably signals "an npm install of Codex lives here"
    // without checking all three names.
    if (!existsSync(join(directory, "codex.cmd"))) continue;
    const resolved = findVendoredCodexExecutable(join(directory, "node_modules", "@openai", "codex"));
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

/**
 * `codexPackageDir` is where `@openai/codex`'s own `package.json` should be — the package whose
 * `bin/codex.js` is the shim `findCodexBehindNpmShim` found on PATH. Returns the real vendored
 * executable's absolute path, or `undefined` if this does not resolve to a real install after
 * all.
 *
 * The platform package name (`@openai/codex-<platform>-<arch>`) is read out of `@openai/codex`'s
 * own `optionalDependencies` rather than assumed, and the `vendor/<target-triple>` directory name
 * is read off disk rather than pasted in as a literal, because the Rust target triple
 * (`x86_64-pc-windows-msvc`) has no formula from `process.platform`/`process.arch` — the only
 * alternative would be hardcoding the same lookup table `@openai/codex`'s own launcher carries
 * (`PLATFORM_PACKAGE_BY_TARGET` in its `bin/codex.js`). If a future release renames that
 * convention, or a platform package ever vendors more than one target triple, every probe below
 * simply finds nothing and this returns `undefined` rather than a wrong path — it never guesses.
 *
 * Two directory layouts are tried because both happen in the wild: npm's global installer nests
 * a package's own dependencies under that package's `node_modules` (the shape observed on the
 * reporter's machine), while a flat/hoisted installer (bun, or npm with a shared store) places
 * the platform package as a sibling instead. Two specific, known paths — not a directory walk.
 */
function findVendoredCodexExecutable(codexPackageDir: string): string | undefined {
  let optionalDependencies: Record<string, unknown> | undefined;
  try {
    const raw = readFileSync(join(codexPackageDir, "package.json"), "utf8");
    optionalDependencies = (JSON.parse(raw) as { optionalDependencies?: Record<string, unknown> }).optionalDependencies;
  } catch {
    return undefined;
  }
  const platformPackageName = `codex-${process.platform}-${process.arch}`;
  if (optionalDependencies === undefined || !(`@openai/${platformPackageName}` in optionalDependencies)) return undefined;

  const candidateRoots = [
    join(codexPackageDir, "node_modules", "@openai", platformPackageName),
    join(dirname(codexPackageDir), platformPackageName),
  ];
  for (const platformPackageDir of candidateRoots) {
    const vendorRoot = join(platformPackageDir, "vendor");
    let entries: Dirent[];
    try {
      entries = readdirSync(vendorRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    // Not ambiguous in practice: the platform package is already scoped to one platform and
    // architecture, so it vendors exactly one target triple. Anything other than exactly one
    // directory here means this guess about the layout was wrong, not that there is a triple to
    // pick among — so this candidate root is abandoned rather than guessed at.
    const targetTriples = entries.filter((entry) => entry.isDirectory());
    if (targetTriples.length !== 1) continue;
    const candidate = join(vendorRoot, targetTriples[0]!.name, "bin", "codex.exe");
    if (isSpawnableFile(candidate)) return resolve(candidate);
  }
  return undefined;
}

/**
 * Same override/environment-variable precedence as {@link detectCodexExecutable}, without the
 * path resolution: a model slug is not a filesystem path. Exists so the CLI can set
 * `CodexAgentClientOptions.model` — the option was previously reachable only by embedding core
 * directly, since neither a flag nor an env var wired it through `bin/shorthand-notes.ts`.
 */
export function resolveCodexModel(
  override?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = override ?? environment.SHORTHAND_CODEX_MODEL;
  return configured !== undefined && configured.length > 0 ? configured : undefined;
}

/**
 * Same override/environment-variable precedence as {@link detectCodexExecutable}, for
 * `CodexAgentClientOptions.baseUrl`. The isolated CODEX_HOME discards the ambient config.toml
 * entirely, so a compliance-mandated endpoint set there is otherwise lost without any CLI way
 * to re-supply it — see the `baseUrl` option's own doc comment for why only the endpoint, not
 * the rest of `model_providers`, can be restored this way.
 */
export function resolveCodexBaseUrl(
  override?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = override ?? environment.SHORTHAND_CODEX_BASE_URL;
  return configured !== undefined && configured.length > 0 ? configured : undefined;
}
