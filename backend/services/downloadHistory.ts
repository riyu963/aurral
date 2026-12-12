// Where each download came from, kept after its job is cleared. A download job holds its source
// (provider, Soulseek user and file, release, indexer, quality) only while the job exists, and
// clearing finished jobs deletes it, so each outcome is copied here as it happens.
//
// The table is created here rather than in a numbered migration so this stays independent of
// upstream's migration list. When the table is new, the outcomes Aurral still remembers are copied
// in once.

import { db } from "../config/db-sqlite.ts";
import type { DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { logger } from "./logger.ts";
import { removeDroppedForkData } from "./forkCleanup.ts";

export type DownloadHistoryEvent = "downloaded" | "upgraded" | "rejected" | "failed";

export type DownloadHistoryRow = {
  id: number;
  job_id: string | null;
  event: DownloadHistoryEvent;
  created_at: number;
  artist_name: string | null;
  track_name: string | null;
  album_name: string | null;
  album_mbid: string | null;
  release_mbid: string | null;
  track_mbid: string | null;
  final_path: string | null;
  source: string | null;
  client: string | null;
  release_title: string | null;
  indexer_name: string | null;
  remote_username: string | null;
  remote_filename: string | null;
  quality_format: string | null;
  quality_bitrate_kbps: number | null;
  quality_sample_rate_hz: number | null;
  quality_bit_depth: number | null;
  reason: string | null;
};

const COLUMNS = `job_id, event, created_at, artist_name, track_name, album_name, album_mbid,
  release_mbid, track_mbid, final_path, source, client, release_title, indexer_name,
  remote_username, remote_filename, quality_format, quality_bitrate_kbps, quality_sample_rate_hz,
  quality_bit_depth, reason`;

const tableExisted = Boolean(
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'download_history'")
    .get(),
);

db.exec(`
  CREATE TABLE IF NOT EXISTS download_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    event TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    artist_name TEXT,
    track_name TEXT,
    album_name TEXT,
    album_mbid TEXT,
    release_mbid TEXT,
    track_mbid TEXT,
    final_path TEXT,
    source TEXT,
    client TEXT,
    release_title TEXT,
    indexer_name TEXT,
    remote_username TEXT,
    remote_filename TEXT,
    quality_format TEXT,
    quality_bitrate_kbps INTEGER,
    quality_sample_rate_hz INTEGER,
    quality_bit_depth INTEGER,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_download_history_job ON download_history(job_id);
  CREATE INDEX IF NOT EXISTS idx_download_history_path ON download_history(final_path);
  CREATE INDEX IF NOT EXISTS idx_download_history_track_mbid ON download_history(track_mbid);
  CREATE INDEX IF NOT EXISTS idx_download_history_album_mbid ON download_history(album_mbid);
  CREATE INDEX IF NOT EXISTS idx_download_history_release_mbid ON download_history(release_mbid);
`);

function importRememberedHistory() {
  db.transaction(() => {
    db.exec(`
      INSERT INTO download_history (${COLUMNS})
      SELECT id, CASE status WHEN 'done' THEN 'downloaded' ELSE 'failed' END,
        COALESCE(completed_at, created_at), artist_name, track_name, album_name, album_mbid,
        release_mbid, track_mbid, CASE status WHEN 'done' THEN final_path END, download_source,
        download_client, release_title, indexer_name, remote_username, remote_filename,
        quality_format, quality_bitrate_kbps, quality_sample_rate_hz, quality_bit_depth,
        CASE status WHEN 'failed' THEN error END
      FROM download_jobs
      WHERE (status = 'done' AND final_path IS NOT NULL AND download_source IS NOT NULL
          AND reused_library_file = 0)
        OR status = 'failed'
    `);
    db.exec(`
      INSERT INTO download_history (${COLUMNS})
      SELECT transfer.job_id, 'rejected', transfer.created_at, transfer.artist_name,
        transfer.track_name, transfer.album_name, job.album_mbid, job.release_mbid,
        job.track_mbid, NULL, 'slskd', 'slskd', NULL, NULL, transfer.username,
        transfer.remote_filename, NULL, NULL, NULL, NULL, transfer.reason
      FROM slskd_transfer_history AS transfer
      LEFT JOIN download_jobs AS job ON job.id = transfer.job_id
      WHERE transfer.status = 'validation_failed'
    `);
  })();
}

if (!tableExisted) {
  try {
    importRememberedHistory();
  } catch (error) {
    logger.warn("downloads", "Could not copy past downloads into the download history", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

removeDroppedForkData();

const insert = db.prepare(`
  INSERT INTO download_history (${COLUMNS})
  VALUES (@jobId, @event, @createdAt, @artistName, @trackName, @albumName, @albumMbid,
    @releaseMbid, @trackMbid, @finalPath, @source, @client, @releaseTitle, @indexerName,
    @remoteUsername, @remoteFilename, @qualityFormat, @qualityBitrateKbps, @qualitySampleRateHz,
    @qualityBitDepth, @reason)
`);

type HistoryJob = Pick<DownloadJob, "id"> &
  Partial<
    Pick<
      DownloadJob,
      | "artistName"
      | "trackName"
      | "albumName"
      | "albumMbid"
      | "releaseMbid"
      | "trackMbid"
      | "downloadSource"
      | "downloadClient"
      | "releaseTitle"
      | "indexerName"
      | "remoteUsername"
      | "remoteFilename"
    >
  >;

export type DownloadHistoryDetails = {
  finalPath?: string | null;
  source?: string | null;
  releaseTitle?: string | null;
  remoteUsername?: string | null;
  remoteFilename?: string | null;
  quality?: {
    format?: string | null;
    bitrateKbps?: number | null;
    sampleRate?: number | null;
    bitDepth?: number | null;
  } | null;
  reason?: string | null;
};

const text = (value: unknown) => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
};
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;

const jobColumns = (job: HistoryJob) => ({
  jobId: job.id,
  artistName: text(job.artistName),
  trackName: text(job.trackName),
  albumName: text(job.albumName),
  albumMbid: text(job.albumMbid),
  releaseMbid: text(job.releaseMbid),
  trackMbid: text(job.trackMbid),
});

const qualityColumns = (quality: DownloadHistoryDetails["quality"]) => ({
  qualityFormat: text(quality?.format),
  qualityBitrateKbps: count(quality?.bitrateKbps),
  qualitySampleRateHz: count(quality?.sampleRate),
  qualityBitDepth: count(quality?.bitDepth),
});

// Only a finished download is the job's current attempt; otherwise the job may still describe an
// earlier one, so the entry holds only what the caller passed.
function sourceColumns(
  event: DownloadHistoryEvent,
  job: HistoryJob,
  details: DownloadHistoryDetails,
) {
  const fromJob = event === "downloaded" || event === "upgraded";
  const jobText = (value: unknown) => (fromJob ? text(value) : null);
  const source = text(details.source) ?? text(job.downloadSource);
  return {
    source,
    client: fromJob ? text(job.downloadClient) : source,
    releaseTitle: text(details.releaseTitle) ?? jobText(job.releaseTitle),
    indexerName: jobText(job.indexerName),
    remoteUsername: text(details.remoteUsername) ?? jobText(job.remoteUsername),
    remoteFilename: text(details.remoteFilename) ?? jobText(job.remoteFilename),
  };
}

/** Never throws: the history is a record of what happened, not part of the download. */
export function recordDownloadHistory(
  event: DownloadHistoryEvent,
  job: HistoryJob | null | undefined,
  details: DownloadHistoryDetails = {},
) {
  if (!job) return;
  try {
    insert.run({
      ...jobColumns(job),
      ...sourceColumns(event, job, details),
      ...qualityColumns(details.quality),
      event,
      createdAt: Date.now(),
      finalPath: text(details.finalPath),
      reason: text(details.reason),
    });
  } catch (error) {
    logger.warn("downloads", "Could not record download history", {
      jobId: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Records each album file that failed verification, with the Soulseek user and file or the release. */
export function recordAlbumFileRejections(
  candidateRaw: unknown,
  source: string,
  jobs: HistoryJob[],
  rejected: { jobId: string; reason: string }[],
) {
  if (rejected.length === 0) return;
  const raw = isObject(candidateRaw) ? candidateRaw : {};
  const files = Array.isArray(raw.files) ? raw.files.filter(isObject) : [];
  const soulseek = source === "soulseek" || source === "slskd";
  for (const { jobId, reason } of rejected) {
    const listed = files.find((entry) => entry.jobId === jobId)?.file;
    recordDownloadHistory("rejected", jobs.find((job) => job.id === jobId) ?? { id: jobId }, {
      source: soulseek ? "slskd" : source,
      remoteUsername: soulseek ? text(raw.user) : null,
      remoteFilename: text(listed),
      releaseTitle: soulseek ? null : text(raw.title),
      reason,
    });
  }
}

const MAX_ENTRIES = 500;

// A Library file's history: its downloads, every other outcome of the jobs that downloaded it,
// and every outcome for the same recording, album, or release.
const historyFor = (paths: string, mbids: string) => `
  WITH paths AS (${paths}), ids AS (${mbids}),
  jobs AS (
    SELECT job_id AS id FROM download_history WHERE final_path IN (SELECT path FROM paths)
    UNION SELECT id FROM download_jobs WHERE final_path IN (SELECT path FROM paths)
  )
  SELECT * FROM download_history
  WHERE final_path IN (SELECT path FROM paths)
    OR job_id IN (SELECT id FROM jobs)
    OR track_mbid IN (SELECT mbid FROM ids WHERE kind = 'track')
    OR album_mbid IN (SELECT mbid FROM ids WHERE kind = 'album')
    OR release_mbid IN (SELECT mbid FROM ids WHERE kind = 'album')
  ORDER BY created_at DESC, id DESC
  LIMIT ${MAX_ENTRIES}
`;

const trackHistoryStmt = db.prepare<{ trackId: number }, DownloadHistoryRow>(
  historyFor(
    "SELECT path FROM library_media_files WHERE track_id = @trackId",
    `SELECT 'track' AS kind, mbid FROM library_tracks WHERE id = @trackId AND mbid IS NOT NULL`,
  ),
);

const albumHistoryStmt = db.prepare<{ albumId: number }, DownloadHistoryRow>(
  historyFor(
    `SELECT path FROM library_media_files WHERE album_id = @albumId
     UNION SELECT media.path FROM library_album_tracks AS link
       JOIN library_media_files AS media ON media.track_id = link.track_id
       WHERE link.album_id = @albumId`,
    `SELECT 'album' AS kind, mbid FROM library_albums WHERE id = @albumId AND mbid IS NOT NULL
     UNION SELECT 'album', release_group_mbid FROM library_albums
       WHERE id = @albumId AND release_group_mbid IS NOT NULL`,
  ),
);

const toEntry = (row: DownloadHistoryRow) => ({
  id: row.id,
  event: row.event,
  at: row.created_at,
  artist: row.artist_name,
  track: row.track_name,
  album: row.album_name,
  path: row.final_path,
  source: row.source,
  client: row.client,
  releaseTitle: row.release_title,
  indexer: row.indexer_name,
  username: row.remote_username,
  remoteFile: row.remote_filename,
  quality: {
    format: row.quality_format,
    bitrateKbps: row.quality_bitrate_kbps,
    sampleRateHz: row.quality_sample_rate_hz,
    bitDepth: row.quality_bit_depth,
  },
  reason: row.reason,
});

export type DownloadHistoryEntry = ReturnType<typeof toEntry>;

export const getTrackDownloadHistory = (trackId: number) =>
  trackHistoryStmt.all({ trackId }).map(toEntry);

export const getAlbumDownloadHistory = (albumId: number) =>
  albumHistoryStmt.all({ albumId }).map(toEntry);
