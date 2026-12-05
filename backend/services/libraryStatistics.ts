// Statistics for the Activity > Statistics page: what the Library holds, the signed-in user's
// listening, and where downloads came from. Read on demand from existing tables; nothing is stored.

import { db } from "../config/db-sqlite.ts";

const TOP = 15;
const LOSSLESS = ["flac", "alac", "wav", "aiff", "aif", "ape", "wv"];
const losslessList = LOSSLESS.map((format) => `'${format}'`).join(", ");

// Files the Library can play right now, without friends' Libraries. A format's name is its file
// extension.
const AVAILABLE = `
  SELECT media.*, lower(coalesce(nullif(trim(media.format), ''), 'unknown')) AS kind
  FROM library_media_files AS media
  WHERE media.available = 1 AND media.source != 'friend'
`;

const totalsStmt = db.prepare<
  [],
  { files: number; bytes: number; durationMs: number; tracks: number; albums: number }
>(`
  SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes,
    COALESCE(SUM(duration_ms), 0) AS durationMs,
    COUNT(DISTINCT track_id) AS tracks, COUNT(DISTINCT album_id) AS albums
  FROM (${AVAILABLE})
`);

const artistCountStmt = db.prepare<[], { artists: number }>(`
  SELECT COUNT(DISTINCT album.artist_id) AS artists
  FROM (${AVAILABLE}) AS media JOIN library_albums AS album ON album.id = media.album_id
`);

const formatsStmt = db.prepare<[], { format: string; files: number; bytes: number }>(`
  SELECT kind AS format, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
  FROM (${AVAILABLE}) GROUP BY kind ORDER BY files DESC, kind
`);

// Hi-res is lossless past CD's 16-bit / 48 kHz; lossless otherwise is CD quality.
const qualityStmt = db.prepare<[], { quality: string; files: number }>(`
  SELECT CASE
      WHEN kind NOT IN (${losslessList}) THEN 'lossy'
      WHEN coalesce(json_extract(quality_json, '$.bitsPerSample'), 0) > 16
        OR coalesce(json_extract(quality_json, '$.sampleRate'), 0) > 48000 THEN 'hires'
      ELSE 'cd'
    END AS quality,
    COUNT(*) AS files
  FROM (${AVAILABLE})
  WHERE quality_json IS NULL OR json_valid(quality_json)
  GROUP BY quality
`);

const sourcesStmt = db.prepare<[], { source: string; files: number }>(`
  SELECT source, COUNT(*) AS files FROM (${AVAILABLE}) GROUP BY source ORDER BY files DESC
`);

const genresStmt = db.prepare<[number], { name: string; tracks: number }>(`
  SELECT MIN(genre.name) AS name, COUNT(DISTINCT genre.entity_id) AS tracks
  FROM library_entity_genres AS genre
  WHERE genre.entity_kind = 'tracks'
    AND genre.entity_id IN (
      SELECT track_id FROM library_media_files WHERE available = 1 AND source != 'friend'
    )
  GROUP BY genre.genre_key
  ORDER BY tracks DESC, name
  LIMIT ?
`);

const artistsStmt = db.prepare<
  [number],
  { id: number; name: string; tracks: number; bytes: number }
>(`
  SELECT artist.id AS id, artist.name AS name, COUNT(DISTINCT media.track_id) AS tracks,
    COALESCE(SUM(media.size), 0) AS bytes
  FROM (${AVAILABLE}) AS media
  JOIN library_albums AS album ON album.id = media.album_id
  JOIN library_artists AS artist ON artist.id = album.artist_id
  GROUP BY artist.id
  ORDER BY tracks DESC, name
  LIMIT ?
`);

const listeningTotalsStmt = db.prepare<
  [number, number],
  { plays: number; durationMs: number; artists: number }
>(`
  SELECT COUNT(*) AS plays, COALESCE(SUM(duration_ms), 0) AS durationMs,
    COUNT(DISTINCT lower(artist)) AS artists
  FROM play_events WHERE user_id = ? AND played_at >= ?
`);

// Each shown artist's Library id, by MusicBrainz id first, then by name; null when the artist is
// not in the Library. The lookups run once per shown row, after the plays are counted.
const listeningArtistsStmt = db.prepare<
  [number, number, number],
  { id: number | null; name: string; plays: number }
>(`
  SELECT top.name AS name, top.plays AS plays,
    COALESCE(
      (SELECT id FROM library_artists WHERE top.mbid IS NOT NULL AND mbid = top.mbid LIMIT 1),
      (SELECT id FROM library_artists WHERE name = top.name COLLATE NOCASE LIMIT 1)
    ) AS id
  FROM (
    SELECT MIN(artist) AS name, MIN(artist_mbid) AS mbid, COUNT(*) AS plays
    FROM play_events WHERE user_id = ? AND played_at >= ?
    GROUP BY lower(artist)
    ORDER BY plays DESC, name
    LIMIT ?
  ) AS top
  ORDER BY top.plays DESC, top.name
`);

// Starts from the user's plays, counted once per recording, then finds each recording's track and
// genres by index. CROSS JOIN keeps that order: started from the genres instead, SQLite scans
// every play for each genre row, which never finishes on a large Library.
export const LISTENING_GENRES_SQL = `
  SELECT MIN(genre.name) AS name, SUM(played.plays) AS plays
  FROM (
    SELECT track_mbid, COUNT(*) AS plays FROM play_events
    WHERE user_id = ? AND played_at >= ? AND track_mbid IS NOT NULL
    GROUP BY track_mbid
  ) AS played
  CROSS JOIN library_tracks AS track ON track.mbid = played.track_mbid
  CROSS JOIN library_entity_genres AS genre
    ON genre.entity_kind = 'tracks' AND genre.entity_id = track.id
  GROUP BY genre.genre_key
  ORDER BY plays DESC, name
  LIMIT ?
`;
const listeningGenresStmt = db.prepare<[number, number, number], { name: string; plays: number }>(
  LISTENING_GENRES_SQL,
);

const hasDownloadHistory = () =>
  Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'download_history'")
      .get(),
  );

const share = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

export function getLibraryStatistics() {
  const totals = totalsStmt.get() ?? { files: 0, bytes: 0, durationMs: 0, tracks: 0, albums: 0 };
  const qualities = new Map(qualityStmt.all().map((row) => [row.quality, row.files]));
  return {
    totals: { ...totals, artists: artistCountStmt.get()?.artists ?? 0 },
    formats: formatsStmt.all().map((row) => ({
      ...row,
      lossless: LOSSLESS.includes(row.format),
      share: share(row.files, totals.files),
    })),
    quality: (["hires", "cd", "lossy"] as const).map((quality) => ({
      quality,
      files: qualities.get(quality) ?? 0,
      share: share(qualities.get(quality) ?? 0, totals.files),
    })),
    sources: sourcesStmt.all().map((row) => ({ ...row, share: share(row.files, totals.files) })),
    genres: genresStmt.all(TOP),
    artists: artistsStmt.all(TOP),
  };
}

export const LISTENING_RANGES = ["all", "24h", "7d", "30d", "90d", "180d", "365d"] as const;
export type ListeningRange = (typeof LISTENING_RANGES)[number];

const HOUR = 60 * 60 * 1000;

// The earliest play a range counts, in the epoch milliseconds play_events stores.
export function listeningRangeStart(range: ListeningRange, now = Date.now()) {
  if (range === "all") return 0;
  const hours = range === "24h" ? 24 : Number.parseInt(range, 10) * 24;
  return now - hours * HOUR;
}

export function getListeningStatistics(userId: number, range: ListeningRange = "all") {
  const since = listeningRangeStart(range);
  return {
    range,
    totals: listeningTotalsStmt.get(userId, since) ?? { plays: 0, durationMs: 0, artists: 0 },
    artists: listeningArtistsStmt.all(userId, since, TOP),
    genres: listeningGenresStmt.all(userId, since, TOP),
  };
}

export function getDownloadStatistics() {
  if (!hasDownloadHistory()) return null;
  const rows = db
    .prepare<[], { source: string | null; event: string; count: number }>(
      `SELECT source, event, COUNT(*) AS count FROM download_history GROUP BY source, event`,
    )
    .all();
  const bySource = new Map<
    string,
    { source: string; downloaded: number; rejected: number; failed: number }
  >();
  const totals = { downloaded: 0, rejected: 0, failed: 0 };
  for (const row of rows) {
    const key = row.source || "unknown";
    const entry = bySource.get(key) ?? { source: key, downloaded: 0, rejected: 0, failed: 0 };
    const field =
      row.event === "rejected" ? "rejected" : row.event === "failed" ? "failed" : "downloaded";
    entry[field] += row.count;
    totals[field] += row.count;
    bySource.set(key, entry);
  }
  return {
    totals,
    sources: [...bySource.values()]
      .filter((entry) => entry.downloaded + entry.rejected + entry.failed > 0)
      .toSorted((a, b) => b.downloaded - a.downloaded || a.source.localeCompare(b.source)),
  };
}
