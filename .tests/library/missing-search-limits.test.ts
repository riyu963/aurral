import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, test, vi } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { utcDay } from "../../lib/releaseDate.ts";

const [
  state,
  { db },
  { dbOps },
  libraryStore,
  managementStore,
  { downloadTracker },
  { downloadWorker },
  { runMissingTrackSearch },
  { missingSearchInterval },
] = await setupIsolatedBackend(
  "missing-search-limits",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/libraryManagementStore.ts"),
  () => import("../../backend/services/downloadJobs/downloadTracker.ts"),
  () => import("../../backend/services/downloadJobs/downloadWorker.ts"),
  () => import("../../backend/services/missingTrackSearch.ts"),
  () => import("../../backend/services/missingSearchLimits.ts"),
);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.UTC(2026, 11, 13, 12);
let sequence = 0;

function dueAlbum({
  releaseDate = null as string | null,
  lastSearchedAt = NOW - 40 * DAY_MS,
} = {}) {
  sequence += 1;
  const suffix = String(sequence).padStart(12, "0");
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`,
    mbid: `bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`,
    name: `Limit Artist ${sequence}`,
  });
  const albumMbid = `cccccccc-cccc-4ccc-8ccc-${suffix}`;
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${albumMbid}`,
    mbid: albumMbid,
    releaseGroupMbid: albumMbid,
    artistId: artist.id,
    title: `Limit Album ${sequence}`,
    releaseDate,
    metadata: { monitored: true, librarySource: "aurral" },
  });
  managementStore.setLibraryManagement({
    entityKind: "album",
    entityId: album.id,
    monitorMode: null,
  });
  db.prepare(
    "UPDATE library_management SET last_missing_search_at = ?, created_at = ? WHERE entity_kind = 'album' AND entity_id = ?",
  ).run(lastSearchedAt, NOW - 365 * DAY_MS, album.id);
  const trackMbid = `dddddddd-dddd-4ddd-8ddd-${suffix}`;
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `recording:${trackMbid}`,
    mbid: trackMbid,
    title: "Missing Track",
    artistName: artist.name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  return albumMbid;
}

const searched = (albumMbid: string) =>
  downloadTracker.getAll().some((job) => job.albumMbid === albumMbid);

const originalSettings = dbOps.getSettings();
const originalWorkerStart = downloadWorker.start;

beforeAll(() => {
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      slskd: { enabled: true, url: "http://127.0.0.1:9", apiKey: "test-key" },
      ytdlp: { enabled: false },
    },
  });
  downloadWorker.start = async () => {};
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  downloadTracker.clearAll();
  for (const table of [
    "library_management",
    "library_album_tracks",
    "library_albums",
    "library_tracks",
    "library_artists",
  ])
    db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM settings WHERE key LIKE 'missing-search:%'").run();
  managementStore.invalidateLibraryManagementCache();
});

afterAll(async () => {
  vi.useRealTimers();
  downloadWorker.start = originalWorkerStart;
  dbOps.updateSettings(originalSettings);
  await cleanupIsolatedState(state);
});

test("a release more than three months old waits a month between searches; a newer or undated one waits a day", async () => {
  const day = (offsetDays: number) => utcDay(NOW + offsetDays * DAY_MS);
  const intervals = [
    ["2026-09-12", 30],
    ["2026-09-13", 1],
    ["2026-11-13", 1],
    ["2026", 1],
    ["2026-08", 30],
    ["2026-09", 1],
    [null, 1],
    ["not a date", 1],
  ] as const;
  for (const [releaseDate, days] of intervals)
    assert.equal(missingSearchInterval(releaseDate, NOW) / DAY_MS, days, String(releaseDate));

  const oldSearchedLately = dueAlbum({ releaseDate: day(-120), lastSearchedAt: NOW - 2 * DAY_MS });
  const oldSearchedLongAgo = dueAlbum({
    releaseDate: day(-120),
    lastSearchedAt: NOW - 31 * DAY_MS,
  });
  const newSearchedLately = dueAlbum({ releaseDate: day(-30), lastSearchedAt: NOW - 2 * DAY_MS });
  const undatedSearchedLately = dueAlbum({ lastSearchedAt: NOW - 2 * DAY_MS });

  assert.equal(await runMissingTrackSearch(), 3);
  assert.deepEqual(
    [oldSearchedLately, oldSearchedLongAgo, newSearchedLately, undatedSearchedLately].map(searched),
    [false, true, true, true],
  );
});

test("the missing search takes 4 albums an hour, longest waiting first, and at most 75 in any 24 hours", async () => {
  const albums = Array.from({ length: 80 }, (_, index) =>
    dueAlbum({ lastSearchedAt: NOW - (100 - index) * DAY_MS }),
  );

  const perHour: number[] = [];
  for (let hour = 0; hour < 24; hour++) {
    vi.setSystemTime(NOW + hour * HOUR_MS);
    perHour.push(await runMissingTrackSearch());
  }
  assert.deepEqual(perHour, [...Array(18).fill(4), 3, ...Array(5).fill(0)]);
  assert.deepEqual(albums.map(searched), [...Array(75).fill(true), ...Array(5).fill(false)]);

  // the first run's four searches leave the window; the searched albums still have downloads queued
  vi.setSystemTime(NOW + DAY_MS + 1);
  assert.equal(await runMissingTrackSearch(), 4);
  assert.deepEqual(albums.slice(75).map(searched), [true, true, true, true, false]);
});

test("failed single songs get their own 4 an hour and 75 a day, longest waiting first", async () => {
  const songs = Array.from({ length: 80 }, (_, index) => {
    vi.setSystemTime(NOW - (100 - index) * DAY_MS);
    const id = downloadTracker.addJob(
      { artistName: "Single Artist", trackName: `Song ${index + 1}` },
      "library",
      { cause: { kind: "request", playlistId: null } },
    );
    assert.ok(id);
    downloadTracker.setFailed(id, "No match");
    return id;
  });
  const albums = [dueAlbum(), dueAlbum()];
  const retried = () => songs.map((id) => downloadTracker.getJob(id)?.status === "pending");

  const perHour: number[] = [];
  for (let hour = 0; hour < 24; hour++) {
    vi.setSystemTime(NOW + hour * HOUR_MS);
    perHour.push(await runMissingTrackSearch());
  }
  assert.deepEqual(perHour, [6, ...Array(17).fill(4), 3, ...Array(5).fill(0)]);
  assert.deepEqual(retried(), [...Array(75).fill(true), ...Array(5).fill(false)]);
  assert.ok(albums.every(searched));

  vi.setSystemTime(NOW + DAY_MS + 1);
  assert.equal(await runMissingTrackSearch(), 4);
  assert.deepEqual(retried().slice(75), [true, true, true, true, false]);
});
