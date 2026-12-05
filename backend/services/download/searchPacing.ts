// Fork: paces automatic searches per provider and keeps a job on its provider until it gets an
// answer. Each provider waits its own interval between searches (20 s for the Tidal plugin, 5 s for
// the rest), so falling back to another provider starts at once. A search that fails in any way
// (rate limited, timed out, provider down) puts that provider on a backoff (1 minute, doubling, at
// most 30) and the job retries the same provider when it ends. Only a search that answers with no
// usable results moves the job to the next provider. Rate limits and timeouts retry until they end;
// any other failure gives up on the provider after MAX_SEARCH_RETRIES.
// yt-dlp is left out: Aurral waits out YouTube's limits itself and tries the other sources first.
//
// Backoffs are kept in the settings table because download workers are separate processes.

import { db } from "../../config/db-sqlite.ts";
import createRateLimiter from "../apiClients/rateLimiter.ts";
import { logger } from "../logger.ts";
import { SourceBusyError } from "./downloadSource.ts";

const DEFAULT_INTERVAL_MS = 5_000;
const TIDAL_INTERVAL_MS = 20_000;
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
export const MAX_SEARCH_RETRIES = 10;

type Backoff = { until: number; strikes: number };

const getSetting = db.prepare<[string], { value: string }>(
  "SELECT value FROM settings WHERE key = ?",
);
const setSetting = db.prepare<[string, string]>(`
  INSERT INTO settings (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value
`);

const backoffKey = (sourceId: string) => `search-backoff:${sourceId}`;

export function readSearchBackoff(sourceId: string): Backoff {
  try {
    const stored = JSON.parse(
      getSetting.get(backoffKey(sourceId))?.value ?? "{}",
    ) as Partial<Backoff>;
    return { until: Number(stored.until) || 0, strikes: Number(stored.strikes) || 0 };
  } catch {
    return { until: 0, strikes: 0 };
  }
}

const writeBackoff = (sourceId: string, backoff: Backoff) =>
  setSetting.run(backoffKey(sourceId), JSON.stringify(backoff));

/** Time between two searches on one provider. */
export const searchIntervalMs = (sourceId: string) =>
  /tidal/i.test(sourceId) ? TIDAL_INTERVAL_MS : DEFAULT_INTERVAL_MS;

// Tests drive searches back to back; the interval itself is covered by searchIntervalMs.
const pacedIntervalMs = (sourceId: string) =>
  process.env.NODE_ENV === "test" ? 0 : searchIntervalMs(sourceId);

const limiters = new Map<string, ReturnType<typeof createRateLimiter>>();
function limiterFor(sourceId: string) {
  let limiter = limiters.get(sourceId);
  if (!limiter) {
    limiter = createRateLimiter(pacedIntervalMs(sourceId), {
      shared: `download-search:${sourceId}`,
    });
    limiters.set(sourceId, limiter);
  }
  return limiter;
}

/** Waits for this provider's next search slot (used by searches that manage their own retries). */
export const waitForSearchTurn = (sourceId: string) =>
  limiterFor(sourceId).schedule(() => undefined);

const RATE_LIMIT_OR_TIMEOUT =
  /\b429\b|too many requests|rate.?limit|timed? ?out|timeout|didn't answer within|ETIMEDOUT/i;

export function isRateLimitOrTimeout(error: unknown) {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const status = Number((error as { status?: unknown } | null)?.status);
  const message = error instanceof Error ? error.message : String(error);
  return status === 429 || RATE_LIMIT_OR_TIMEOUT.test(message) || RATE_LIMIT_OR_TIMEOUT.test(code);
}

export type PacedSearch<T> =
  | { results: T }
  | { retryInMs: number; reason: string; counted: boolean };

/**
 * Runs one search on `sourceId` in its turn. A failure returns how long to wait before the job
 * tries this provider again, instead of moving on; past `MAX_SEARCH_RETRIES` it throws, so the
 * caller's normal fallback takes over.
 */
export async function pacedSearch<T>(
  sourceId: string,
  retries: number,
  search: () => Promise<T>,
): Promise<PacedSearch<T>> {
  const waiting = readSearchBackoff(sourceId).until - Date.now();
  if (waiting > 0)
    return { retryInMs: waiting, reason: `${sourceId} is backing off`, counted: false };
  await waitForSearchTurn(sourceId);
  try {
    const results = await search();
    if (readSearchBackoff(sourceId).strikes) writeBackoff(sourceId, { until: 0, strikes: 0 });
    return { results };
  } catch (error) {
    // yt-dlp waits out YouTube's limits itself (and a source that names when to come back is left
    // to that wait), so their failures take Aurral's own path: the other sources first.
    if (sourceId === "ytdlp" || error instanceof SourceBusyError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    // Rate limits and timeouts end on their own, so they never use up the retries.
    if (!isRateLimitOrTimeout(error) && retries >= MAX_SEARCH_RETRIES) throw error;
    const previous = readSearchBackoff(sourceId);
    const strikes = previous.strikes + 1;
    const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** (strikes - 1));
    writeBackoff(sourceId, { until: Math.max(previous.until, Date.now() + wait), strikes });
    logger.warn("downloads", "Search failed; retrying the same download source later", {
      source: sourceId,
      reason,
      retryInSeconds: Math.round(wait / 1000),
      retry: retries + 1,
      limited: isRateLimitOrTimeout(error),
    });
    return { retryInMs: wait, reason, counted: true };
  }
}

/** The payload that brings a job back to the same provider's search after `retryInMs`. */
export const retrySearchLater = <Payload extends { searchRetries?: number | null }>(
  payload: Payload,
  searched: { retryInMs: number; counted: boolean },
) => ({
  ...payload,
  searchRetries: (Number(payload.searchRetries) || 0) + (searched.counted ? 1 : 0),
  delaySeconds: Math.max(1, Math.ceil(searched.retryInMs / 1000)),
});
