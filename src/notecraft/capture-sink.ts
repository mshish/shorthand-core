import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { shorthandConfigDirectory } from "../config.js";
import { NoteCraftCommandApi, parseNoteCraftTree, type NoteCraftApi, type NoteCraftTreeNode } from "./api.js";
import { NoteCraftMcpClient } from "./mcp-client.js";
import { NoteCraftNoteSink } from "./page-sink.js";

/**
 * Where core reaches `NoteCraftNoteSink` from. Each note gets its own page in NoteCraft:
 * made on first use under the chosen section, remembered in a state file keyed by a hash of
 * the note's path, and reused on every later call for the same note, so a resumed capture
 * keeps writing the same page. A page deleted in NoteCraft is noticed (it no longer loads)
 * and a new one is made in its place.
 *
 * With no section given, meeting pages go in a "Meetings" section of a "Shorthand"
 * notebook, both made the first time they are needed and found by title after that.
 *
 * With a week given ("Dec 21 – Dec 27"), meetings are grouped by week the way the Google Docs
 * weekly doc groups them under a tab per week: the page goes in a section of that title, made
 * when missing, inside the notebook or section group the section option names (the "Shorthand"
 * notebook when left out), and is named "Mon 12-21 - Title" rather than "2026-12-21 - Title".
 * The week only places a page that has to be made: a resumed capture keeps writing the page it
 * already has, whichever week it is in.
 */

export const DEFAULT_NOTEBOOK_TITLE = "Shorthand";
export const DEFAULT_SECTION_TITLE = "Meetings";

export type OpenNoteCraftOptions = Readonly<{
  /** `notecraft-cli`, or the path to it. Falls back to `NOTECRAFT_CLI`, then the PATH. */
  executable?: string;
  /** The notebooks folder NoteCraft's server opens; NoteCraft's own setting when left out. */
  notebooksFolder?: string;
}>;

/**
 * One headless NoteCraft MCP server for this process. The sink and the transcript mirror
 * share it, so a capture runs one server however many pages it writes. Close it when done.
 */
export function openNoteCraft(environment: NodeJS.ProcessEnv, options: OpenNoteCraftOptions = {}): NoteCraftApi {
  return new NoteCraftCommandApi(
    new NoteCraftMcpClient({
      environment,
      ...(options.executable === undefined ? {} : { executable: options.executable }),
      ...(options.notebooksFolder === undefined ? {} : { notebooksFolder: options.notebooksFolder }),
    }),
  );
}

export type ResolveNoteCraftSinkOptions = Readonly<{
  api: NoteCraftApi;
  /**
   * The section (or page) to add meeting pages to: its titles as NoteCraft shows them, joined
   * with "/" ("Work/Meetings", matched without regard to case), or its NoteCraft path. Left
   * out, the "Meetings" section of the "Shorthand" notebook.
   */
  section?: string;
  /**
   * The week's section title, such as "Dec 21 – Dec 27": pages go in that section of the
   * notebook or section group `section` names, a section per week, as the doc comment above says.
   */
  week?: string;
  capturesDirectory?: string;
  /** When the capture started, for the notes' status lines and the date their name leads with. */
  startedAt?: Date;
  /** Called with the notes' new name each time the agent names the meeting. */
  onRenamed?: (name: string) => void;
}>;

export type ResolveNoteCraftSinkResult =
  | Readonly<{ ok: true; sink: NoteCraftNoteSink }>
  | Readonly<{ ok: false; message: string }>;

/**
 * `transcriptPagePath` is the page `resolveNoteCraftTranscriptMirror` writes the transcript
 * into, a subpage of the notes page. Making a new notes page rewrites this file without it,
 * so the transcript follows its meeting.
 */
export type NoteCraftCaptureState = Readonly<{
  /** The section option the page was made under, "" for the default; another one makes a new page. */
  section: string;
  pagePath: string;
  createdAt: string;
  transcriptPagePath?: string;
}>;

export type NoteCraftCaptureTarget = Readonly<{ pagePath: string; statePath: string; state: NoteCraftCaptureState }>;

export type ResolveNoteCraftTargetResult =
  | Readonly<{ ok: true; target: NoteCraftCaptureTarget }>
  | Readonly<{ ok: false; message: string }>;

export async function resolveNoteCraftSink(
  notePath: string,
  environment: NodeJS.ProcessEnv,
  options: ResolveNoteCraftSinkOptions,
): Promise<ResolveNoteCraftSinkResult> {
  const resolved = await resolveNoteCraftTarget(notePath, environment, options);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    sink: new NoteCraftNoteSink({
      api: options.api,
      pagePath: resolved.target.pagePath,
      ...(weekOf(options) === undefined ? {} : { titleStyle: "weekday" as const }),
      ...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
      ...(options.onRenamed === undefined ? {} : { onRenamed: options.onRenamed }),
    }),
  };
}

/** The page one note's capture writes into, made or reused as `resolveNoteCraftSink` describes. */
export async function resolveNoteCraftTarget(
  notePath: string,
  environment: NodeJS.ProcessEnv,
  options: ResolveNoteCraftSinkOptions,
): Promise<ResolveNoteCraftTargetResult> {
  const { api } = options;
  const section = options.section?.trim() ?? "";
  const capturesDirectory = options.capturesDirectory ?? join(shorthandConfigDirectory(environment), "captures");
  const statePath = join(capturesDirectory, `notecraft-${captureIdFor(notePath)}.json`);

  const saved = await savedState(statePath, section);
  if (saved !== undefined && (await api.loadPage(saved.pagePath)).ok) {
    return { ok: true, target: { pagePath: saved.pagePath, statePath, state: saved } };
  }

  const week = weekOf(options);
  const parent =
    week !== undefined
      ? await weekSection(api, section, week)
      : section.length > 0
        ? await chosenSection(api, section)
        : await defaultSection(api);
  if (!parent.ok) return parent;
  const made = await api.createNode(parent.path, "page", basename(notePath, extname(notePath)));
  if (!made.ok) return { ok: false, message: `Could not make the notes page in NoteCraft: ${made.error.message}` };
  const state: NoteCraftCaptureState = { section, pagePath: made.value, createdAt: new Date().toISOString() };
  await writeNoteCraftCaptureState(statePath, state);
  return { ok: true, target: { pagePath: made.value, statePath, state } };
}

type Located = Readonly<{ ok: true; path: string }> | Readonly<{ ok: false; message: string }>;

/**
 * The section or page `wanted` names: by its titles from the notebook down, or by its path.
 * Never made: a name that matches nothing is more likely a typo than a wish for a new section.
 */
async function chosenSection(api: NoteCraftApi, wanted: string): Promise<Located> {
  const found = await findNode(api, wanted, ["section", "page"]);
  if (!found.ok) return found;
  if (found.node === undefined) {
    return { ok: false, message: `NoteCraft has no section called ${wanted}. Check the section in Shorthand's settings.` };
  }
  return { ok: true, path: found.node.path };
}

/**
 * The week's section, made when missing, inside the notebook or section group `container`
 * names, or the "Shorthand" notebook when it is empty. Found by title, so every meeting that
 * week lands in the same section whichever capture made it.
 */
async function weekSection(api: NoteCraftApi, container: string, week: string): Promise<Located> {
  let parent: string;
  if (container.length > 0) {
    const found = await findNode(api, container, ["notebook", "section-group", "section", "page"]);
    if (!found.ok) return found;
    if (found.node === undefined) {
      return { ok: false, message: `NoteCraft has no notebook or section group called ${container}. Check the section in Shorthand's settings.` };
    }
    if (found.node.kind !== "notebook" && found.node.kind !== "section-group") {
      return {
        ok: false,
        message: `Weekly sections go in a notebook or section group, and ${container} is a ${found.node.kind}. Check the section in Shorthand's settings.`,
      };
    }
    parent = found.node.path;
  } else {
    const notebook = await defaultNotebook(api);
    if (!notebook.ok) return notebook;
    parent = notebook.path;
  }
  const listing = await api.tree(parent);
  if (!listing.ok) return { ok: false, message: `Could not read NoteCraft's notebooks: ${listing.error.message}` };
  const existing = parseNoteCraftTree(listing.value).find((node) => node.depth === 1 && node.kind === "section" && node.title === week);
  if (existing !== undefined) return { ok: true, path: existing.path };
  const made = await api.createNode(parent, "section", week);
  if (!made.ok) return { ok: false, message: `Could not make the ${week} section in NoteCraft: ${made.error.message}` };
  return { ok: true, path: made.value };
}

/** The first node of one of `kinds` that `wanted` names by its titles (any case) or its path. */
async function findNode(
  api: NoteCraftApi,
  wanted: string,
  kinds: readonly string[],
): Promise<Readonly<{ ok: true; node: NoteCraftTreeNode | undefined }> | Readonly<{ ok: false; message: string }>> {
  const listing = await api.tree();
  if (!listing.ok) return { ok: false, message: `Could not read NoteCraft's notebooks: ${listing.error.message}` };
  const byTitles = wanted
    .split("/")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)
    .join("/");
  const titles: string[] = [];
  for (const node of parseNoteCraftTree(listing.value)) {
    titles.length = node.depth;
    titles.push(node.title.trim().toLowerCase());
    if (!kinds.includes(node.kind)) continue;
    if (node.path === wanted || titles.join("/") === byTitles) return { ok: true, node };
  }
  return { ok: true, node: undefined };
}

/** The "Shorthand" notebook, made when missing. */
async function defaultNotebook(api: NoteCraftApi): Promise<Located> {
  const listing = await api.tree();
  if (!listing.ok) return { ok: false, message: `Could not read NoteCraft's notebooks: ${listing.error.message}` };
  const found = parseNoteCraftTree(listing.value).find(
    (node) => node.depth === 0 && node.kind === "notebook" && node.title === DEFAULT_NOTEBOOK_TITLE,
  );
  if (found !== undefined) return { ok: true, path: found.path };
  const notebook = await api.createNotebook(DEFAULT_NOTEBOOK_TITLE);
  if (!notebook.ok) return { ok: false, message: `Could not make the ${DEFAULT_NOTEBOOK_TITLE} notebook in NoteCraft: ${notebook.error.message}` };
  return { ok: true, path: notebook.value };
}

/**
 * The "Meetings" section of the "Shorthand" notebook, made when either is missing. Found by
 * title rather than a stored path, so every capture finds it whichever one made it; one the
 * user renames simply gets a new one beside it.
 */
async function defaultSection(api: NoteCraftApi): Promise<Readonly<{ ok: true; path: string }> | Readonly<{ ok: false; message: string }>> {
  const listing = await api.tree();
  if (!listing.ok) return { ok: false, message: `Could not read NoteCraft's notebooks: ${listing.error.message}` };
  const nodes = parseNoteCraftTree(listing.value);
  let notebookPath: string | undefined;
  let sectionPath: string | undefined;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    if (node.depth !== 0 || node.kind !== "notebook" || node.title !== DEFAULT_NOTEBOOK_TITLE) continue;
    notebookPath = node.path;
    for (let child = index + 1; child < nodes.length && nodes[child]!.depth > 0; child += 1) {
      const candidate = nodes[child]!;
      if (candidate.depth === 1 && candidate.kind === "section" && candidate.title === DEFAULT_SECTION_TITLE) {
        sectionPath = candidate.path;
        break;
      }
    }
    break;
  }
  if (sectionPath !== undefined) return { ok: true, path: sectionPath };
  if (notebookPath === undefined) {
    const notebook = await api.createNotebook(DEFAULT_NOTEBOOK_TITLE);
    if (!notebook.ok) return { ok: false, message: `Could not make the ${DEFAULT_NOTEBOOK_TITLE} notebook in NoteCraft: ${notebook.error.message}` };
    notebookPath = notebook.value;
  }
  const made = await api.createNode(notebookPath, "section", DEFAULT_SECTION_TITLE);
  if (!made.ok) return { ok: false, message: `Could not make the ${DEFAULT_SECTION_TITLE} section in NoteCraft: ${made.error.message}` };
  return { ok: true, path: made.value };
}

export async function writeNoteCraftCaptureState(statePath: string, state: NoteCraftCaptureState): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function weekOf(options: ResolveNoteCraftSinkOptions): string | undefined {
  const week = options.week?.trim();
  return week === undefined || week.length === 0 ? undefined : week;
}

/** Case-folded on Windows for the reason the Google resolver gives: NTFS ignores case. */
function captureIdFor(notePath: string): string {
  const resolved = resolve(notePath);
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return createHash("sha256").update(normalized).digest("hex");
}

/** A missing or unreadable state file is a cache miss, never an error. */
async function savedState(statePath: string, section: string): Promise<NoteCraftCaptureState | undefined> {
  let raw: string;
  try {
    raw = await readFile(statePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<NoteCraftCaptureState>;
    if (parsed.section !== section || typeof parsed.pagePath !== "string" || parsed.pagePath.length === 0) return undefined;
    return {
      section,
      pagePath: parsed.pagePath,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      ...(typeof parsed.transcriptPagePath === "string" && parsed.transcriptPagePath.length > 0
        ? { transcriptPagePath: parsed.transcriptPagePath }
        : {}),
    };
  } catch {
    return undefined;
  }
}
