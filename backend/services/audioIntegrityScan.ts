// Library audio check: works through every available Library file in the background, a slice at a
// time, and remembers each file's result by path, size, and mtime. A file is checked again only when
// it changes, so a replaced or re-tagged file leaves the damaged list on its own.
//
// The table is created here rather than in a numbered migration so this stays independent of
// upstream's migration list.

import { stat } from "node:fs/promises";
import { db } from "../config/db-sqlite.ts";
import { checkAudioIntegrity, type AudioIntegrityStatus } from "./audioIntegrity.ts";
import { logger } from "./logger.ts";

const SLICE_MS = 10 * 60_000;
const BATCH = 100;
const KEEP_UNINDEXED_MS = 24 * 60 * 60_000;
const STATE_KEY = "audio-check:state";
const PAUSED_KEY = "audio-check:paused";

db.exec(`
  CREATE TABLE IF NOT EXISTS audio_integrity (
    path TEXT PRIMARY KEY NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER,
    status TEXT NOT NULL,
    reason TEXT,
    checked_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audio_integrity_status ON audio_integrity(status);
`);

type ScanState = {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  checkedThisRun: number;
};

type PendingFile = { path: string; size: number; mtimeMs: number | null };

// A stored result counts only while it still describes the file on disk.
const CURRENT = `
  result.path = media.path AND result.size = media.size AND result.mtime_ms IS media.mtime_ms
`;

const statements = {
  pending: db.prepare<[number], PendingFile>(`
    SELECT media.path, MAX(media.size) AS size, MAX(media.mtime_ms) AS mtimeMs
    FROM library_media_files AS media
    LEFT JOIN audio_integrity AS result ON ${CURRENT}
    WHERE media.available = 1 AND media.source != 'friend' AND result.path IS NULL
    GROUP BY media.path
    ORDER BY MIN(media.id)
    LIMIT ?
  `),
  counts: db.prepare<[], { total: number; checked: number; damaged: number; skipped: number }>(`
    SELECT
      COUNT(*) AS total,
      COUNT(result.path) AS checked,
      COALESCE(SUM(result.status = 'damaged'), 0) AS damaged,
      COALESCE(SUM(result.status = 'skipped'), 0) AS skipped
    FROM (
      SELECT DISTINCT path, size, mtime_ms FROM library_media_files
      WHERE available = 1 AND source != 'friend'
    ) AS media
    LEFT JOIN audio_integrity AS result ON ${CURRENT}
  `),
  damaged: db.prepare<
    [],
    {
      path: string;
      reason: string | null;
      checkedAt: number;
      trackId: number;
      albumId: number | null;
      trackTitle: string | null;
      artistName: string | null;
      albumTitle: string | null;
    }
  >(`
    SELECT
      media.path,
      result.reason,
      result.checked_at AS checkedAt,
      media.track_id AS trackId,
      media.album_id AS albumId,
      track.title AS trackTitle,
      artist.name AS artistName,
      album.title AS albumTitle
    FROM audio_integrity AS result
    JOIN library_media_files AS media
      ON ${CURRENT} AND media.available = 1 AND media.source != 'friend'
    LEFT JOIN library_tracks AS track ON track.id = media.track_id
    LEFT JOIN library_albums AS album ON album.id = media.album_id
    LEFT JOIN library_artists AS artist ON artist.id = album.artist_id
    WHERE result.status = 'damaged'
    GROUP BY media.path
    ORDER BY artist.name COLLATE NOCASE, album.title COLLATE NOCASE, media.path
    LIMIT 500
  `),
  mediaFile: db.prepare<[string], PendingFile>(`
    SELECT path, size, mtime_ms AS mtimeMs FROM library_media_files
    WHERE path = ? AND available = 1 LIMIT 1
  `),
  save: db.prepare<[string, number, number | null, AudioIntegrityStatus, string | null, number]>(`
    INSERT INTO audio_integrity (path, size, mtime_ms, status, reason, checked_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      status = excluded.status,
      reason = excluded.reason,
      checked_at = excluded.checked_at
  `),
  // A download's result is saved before the Library indexes its file, so a recent one is kept.
  forgetGone: db.prepare<[number]>(`
    DELETE FROM audio_integrity
    WHERE path NOT IN (SELECT path FROM library_media_files) AND checked_at < ?
  `),
  forgetAll: db.prepare("DELETE FROM audio_integrity"),
  getSetting: db.prepare<[string], { value: string }>("SELECT value FROM settings WHERE key = ?"),
  setSetting: db.prepare<[string, string]>(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `),
};

function readState(): ScanState {
  try {
    const stored = JSON.parse(
      statements.getSetting.get(STATE_KEY)?.value ?? "{}",
    ) as Partial<ScanState>;
    return {
      running: stored.running === true,
      startedAt: typeof stored.startedAt === "number" ? stored.startedAt : null,
      finishedAt: typeof stored.finishedAt === "number" ? stored.finishedAt : null,
      checkedThisRun: Number(stored.checkedThisRun) || 0,
    };
  } catch {
    return { running: false, startedAt: null, finishedAt: null, checkedThisRun: 0 };
  }
}

const writeState = (state: ScanState) =>
  statements.setSetting.run(STATE_KEY, JSON.stringify(state));

export const isAudioCheckPaused = () => statements.getSetting.get(PAUSED_KEY)?.value === "true";

export function setAudioCheckPaused(paused: boolean) {
  statements.setSetting.run(PAUSED_KEY, paused ? "true" : "false");
}

async function checkAndSave(file: PendingFile) {
  const checked = await checkAudioIntegrity(file.path);
  statements.save.run(
    file.path,
    file.size,
    file.mtimeMs,
    checked.status,
    checked.reason,
    Date.now(),
  );
  if (checked.status === "damaged") {
    logger.warn("library", "Library file has damaged audio", {
      path: file.path,
      reason: checked.reason,
    });
  }
  return checked;
}

/**
 * Checks unchecked and changed Library files for up to `sliceMs`, then stops; the schedule picks up
 * where it left off. Stops early when paused or aborted. Returns how many files it checked.
 */
export async function runAudioCheckSlice({
  sliceMs = SLICE_MS,
  signal,
}: { sliceMs?: number; signal?: AbortSignal } = {}) {
  if (isAudioCheckPaused()) return 0;
  statements.forgetGone.run(Date.now() - KEEP_UNINDEXED_MS);
  const deadline = Date.now() + sliceMs;
  const previous = readState();
  // a run that ran out of time keeps its count, so the speed estimate spans the whole pass
  const state: ScanState = {
    running: true,
    startedAt: previous.running && previous.startedAt ? previous.startedAt : Date.now(),
    finishedAt: null,
    checkedThisRun: previous.running ? previous.checkedThisRun : 0,
  };
  writeState(state);
  let checked = 0;
  let finished = false;
  try {
    while (Date.now() < deadline && !signal?.aborted && !isAudioCheckPaused()) {
      const batch = statements.pending.all(BATCH);
      if (!batch.length) {
        finished = true;
        break;
      }
      for (const file of batch) {
        if (Date.now() >= deadline || signal?.aborted) break;
        await checkAndSave(file);
        checked += 1;
        state.checkedThisRun += 1;
        writeState(state);
      }
    }
  } finally {
    writeState(
      finished || isAudioCheckPaused()
        ? { ...state, running: false, finishedAt: finished ? Date.now() : null }
        : state,
    );
  }
  return checked;
}

/**
 * Saves a download's audio check for the file it became, so the Library check skips it until the
 * file changes or a fresh check starts. Tags written after the check change no audio.
 */
export async function rememberCheckedDownload(filePath: string) {
  try {
    const { size, mtimeMs } = await stat(filePath);
    statements.save.run(filePath, size, mtimeMs, "ok", null, Date.now());
  } catch (error) {
    logger.info("library", "Could not save a download's audio check", {
      path: filePath,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Checks one Library file now, whatever is stored, and returns the new result. */
export async function recheckLibraryFile(filePath: string) {
  const file = statements.mediaFile.get(filePath);
  if (!file) return null;
  return checkAndSave(file);
}

/** Forgets every stored result so the next slices check the whole Library again. */
export function restartAudioCheck() {
  statements.forgetAll.run();
  writeState({ running: false, startedAt: null, finishedAt: null, checkedThisRun: 0 });
}

export function describeAudioCheck() {
  const counts = statements.counts.get() ?? { total: 0, checked: 0, damaged: 0, skipped: 0 };
  const state = readState();
  const remaining = Math.max(0, counts.total - counts.checked);
  const elapsed = state.running && state.startedAt ? Date.now() - state.startedAt : 0;
  // Slices run 10 of every 15 minutes, so elapsed time already includes the gaps between them.
  const msPerFile =
    state.checkedThisRun >= 5 && elapsed > 0 ? elapsed / state.checkedThisRun : null;
  return {
    paused: isAudioCheckPaused(),
    running: state.running,
    finishedAt: state.finishedAt,
    total: counts.total,
    checked: counts.checked,
    remaining,
    damaged: counts.damaged,
    skipped: counts.skipped,
    estimatedMsLeft: msPerFile && remaining ? Math.round(msPerFile * remaining) : null,
    damagedFiles: counts.damaged ? statements.damaged.all() : [],
  };
}
