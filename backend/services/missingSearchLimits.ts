// Fork: limits on the hourly automatic missing-track search. At most 75 albums in any 24 hours, each
// hourly run taking its share (4), so a backlog drains steadily instead of all in the first run.
// Releases more than three months old are searched once a month instead of once a day.
// Songs requested on their own have the same limits separately, but are always retried daily.
// Retry and manual searches aren't limited.

import { db } from "../config/db-sqlite.ts";
import type { SettingsRow } from "../db/rows.ts";
import { utcDay } from "../../lib/releaseDate.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * DAY_MS;
const OLD_RELEASE_MONTHS = 3;
export const MISSING_SEARCH_DAILY_LIMIT = 75;
export const SONG_RETRY_DAILY_LIMIT = 75;
const RUNS_PER_DAY = 24;

/** What one hourly run may take: its share of the day, and never past the rolling 24-hour limit. */
const runAllowance = (dailyLimit: number, usedInLastDay: number) =>
  Math.max(0, Math.min(Math.ceil(dailyLimit / RUNS_PER_DAY), dailyLimit - usedInLastDay));

/** The last day a release date could mean: "2026" is 2026-12-31, "2026-10" is 2026-10-31. */
function latestReleaseDay(releaseDate: string | null | undefined) {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(String(releaseDate ?? "").trim());
  if (!match) return null;
  const [, year = "", month, day] = match;
  if (day && month) return `${year}-${month}-${day}`;
  const lastMonth = month ? Number(month) : 12;
  return utcDay(Date.UTC(Number(year), lastMonth, 0));
}

/** How long an album waits between automatic searches. An undated album waits a day. */
export function missingSearchInterval(releaseDate: string | null | undefined, now = Date.now()) {
  const released = latestReleaseDay(releaseDate);
  if (!released) return DAY_MS;
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - OLD_RELEASE_MONTHS);
  return released < utcDay(cutoff) ? MONTH_MS : DAY_MS;
}

const searchedSince = db.prepare<[number], { count: number }>(`
  SELECT COUNT(*) AS count FROM library_management
  WHERE entity_kind = 'album' AND last_missing_search_at > ?
`);

/** How many albums this run of the missing-track search may search. */
export function missingSearchBudget(now = Date.now()) {
  return runAllowance(MISSING_SEARCH_DAILY_LIMIT, searchedSince.get(now - DAY_MS)?.count ?? 0);
}

// A retried job keeps no time of its retry, so the last day's retry times are kept in one setting.
const SONG_RETRIES_KEY = "missing-search:song-retries";
const readSetting = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const writeSetting = db.prepare<[string, string]>(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
);

function recentSongRetries(now: number) {
  const stored: unknown = JSON.parse(readSetting.get(SONG_RETRIES_KEY)?.value ?? "[]");
  if (!Array.isArray(stored)) return [];
  return stored.filter((at): at is number => typeof at === "number" && at > now - DAY_MS);
}

/** How many failed single songs this run may retry. */
export const songRetryBudget = (now = Date.now()) =>
  runAllowance(SONG_RETRY_DAILY_LIMIT, recentSongRetries(now).length);

export function recordSongRetries(count: number, now = Date.now()) {
  if (count === 0) return;
  const retries = [...recentSongRetries(now), ...Array.from({ length: count }, () => now)];
  writeSetting.run(SONG_RETRIES_KEY, JSON.stringify(retries));
}
