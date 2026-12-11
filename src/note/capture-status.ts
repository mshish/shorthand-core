import type { NoteCaptureOutcome } from "./sink.js";

/**
 * The status lines a sink that owns its whole page shows above the notes during a live
 * capture: "Taking notes" while it runs, then "Notes complete" or "Notes stopped early" with
 * the length. Shared by the Google Docs and NoteCraft sinks, so both read the same.
 */

/** The site the status line's "by Shorthand" links to. */
export const SHORTHAND_SITE_URL = "https://shorthand.ing";

export type CaptureStatus = { state: "running"; updatedAt: Date } | { state: NoteCaptureOutcome; endedAt: Date };

export type CaptureClock = Readonly<{ locale?: string | undefined; timeZone?: string | undefined }>;

/** The status lines for a capture that started at `startedAt`, as Markdown paragraphs. */
export function captureStatusLines(status: CaptureStatus | undefined, startedAt: Date, clock: CaptureClock = {}): readonly string[] {
  if (status === undefined) return [];
  const time = (date: Date) => formatTime(date, clock.locale, clock.timeZone);
  const started = `${formatDay(startedAt, clock.locale, clock.timeZone)} · Started ${time(startedAt)}`;
  if (status.state === "running") {
    return [`📝 Taking notes · Updated ${time(status.updatedAt)} · by [Shorthand](${SHORTHAND_SITE_URL})`, started];
  }
  const length = formatDuration(status.endedAt.getTime() - startedAt.getTime());
  const headline = status.state === "complete" ? `✅ Notes complete · ${time(status.endedAt)}` : `⚠️ Notes stopped early · ${time(status.endedAt)}`;
  return [headline, `${started} · ${length}`];
}

function formatTime(date: Date, locale: string | undefined, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(timeZone === undefined ? {} : { timeZone }) }).format(date);
}

function formatDay(date: Date, locale: string | undefined, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(date);
}

/** The local calendar date as YYYY-MM-DD, whatever the locale writes dates as. */
export function isoDate(date: Date, timeZone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(date);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** "Mon 11-30": English day abbreviation, month and day unpadded, no year. */
export function weekdayDate(date: Date, timeZone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "numeric",
    day: "numeric",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(date);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("weekday")} ${part("month")}-${part("day")}`;
}

function formatDuration(milliseconds: number): string {
  const minutes = Math.max(1, Math.round(milliseconds / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}
