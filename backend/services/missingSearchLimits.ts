// Fork: limits on the automatic missing-track search. Releases more than three months old are
// searched once a month instead of once a day, and at most 75 albums are searched in any 24 hours.
// Retry, manual searches and upgrades don't count and aren't limited.

import { db } from "../config/db-sqlite.ts";
import { utcDay } from "../../lib/releaseDate.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * DAY_MS;
const OLD_RELEASE_MONTHS = 3;
export const MISSING_SEARCH_DAILY_LIMIT = 75;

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

/** How many more albums the automatic search may take on before 24 hours of searches reach the limit. */
export function missingSearchBudget(now = Date.now()) {
  const used = searchedSince.get(now - DAY_MS)?.count ?? 0;
  return Math.max(0, MISSING_SEARCH_DAILY_LIMIT - used);
}
