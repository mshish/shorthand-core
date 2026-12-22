import type { Section } from "./markers.js";
import { SIDECAR_SENTINEL } from "./sidecar.js";

/**
 * The sidecar's Markdown as sections for a destination that shows no Obsidian callouts: one per `## ` heading
 * (connection and session, or a resume marker), with the file's own header and its
 * Obsidian callout syntax dropped, since Google Docs and NoteCraft show neither.
 */
export function transcriptSections(sidecarContent: string): readonly Section[] {
  const sections: Section[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  for (const line of sidecarContent.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      if (current !== undefined) sections.push(toSection(current));
      current = { heading: line.slice(3).trim(), lines: [] };
      continue;
    }
    if (current === undefined) continue;
    current.lines.push(plainLine(line));
  }
  if (current !== undefined) sections.push(toSection(current));
  return sections;
}

function toSection(current: { heading: string; lines: string[] }): Section {
  return { heading: current.heading, markdown: current.lines.join("\n").trim() };
}

function plainLine(line: string): string {
  if (line === SIDECAR_SENTINEL) return "";
  const callout = /^>\s*\[![^\]]+\]\s*(.*)$/.exec(line);
  if (callout !== null) return callout[1] === undefined || callout[1].length === 0 ? "" : `**${callout[1]}**`;
  if (line.startsWith(">")) return line.replace(/^>\s?/, "");
  return line;
}
