import type { Section } from "../note/markers.js";

/**
 * The Markdown a NoteCraft notes page holds: a status preamble, then one level-two heading
 * per section. The page is Shorthand's, the way a Google Docs notes tab is, so it carries no
 * marker comments: NoteCraft's editor keeps only its own comments when someone edits a page
 * in the window, so a boundary made of comments would not survive the first edit there.
 *
 * Sections are found the way NoteCraft itself reads the page: a level-one or level-two ATX
 * heading outside a fenced code block starts one. Anything above the first heading is the
 * preamble and is not part of any section; the status lines live there.
 */

/** The page's body for these sections, below the given preamble lines. */
export function renderPage(sections: readonly Section[], preamble: readonly string[] = []): string {
  const blocks: string[] = [];
  if (preamble.length > 0) blocks.push(preamble.join("\n\n"));
  for (const section of sections) {
    const markdown = section.markdown.replace(/^\n+|\n+$/g, "");
    blocks.push(markdown.length === 0 ? `## ${section.heading.trim()}` : `## ${section.heading.trim()}\n\n${markdown}`);
  }
  return blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`;
}

/** The sections a page body holds. */
export function parsePage(body: string): readonly Section[] {
  const sections: Section[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  let fence: string | undefined;
  const flush = (): void => {
    if (current === undefined) return;
    sections.push({ heading: current.heading, markdown: current.lines.join("\n").replace(/^\n+|\n+$/g, "").replace(/[ \t]+$/gm, "") });
  };
  for (const line of body.split(/\r?\n/)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
    } else if (fence === undefined) {
      const heading = /^ {0,3}(#{1,2})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (heading !== null && heading[2]!.trim().length > 0) {
        flush();
        current = { heading: heading[2]!.trim(), lines: [] };
        continue;
      }
    }
    current?.lines.push(line);
  }
  flush();
  return sections;
}
