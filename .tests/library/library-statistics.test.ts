import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [
  state,
  { db },
  store,
  { recordDownloadHistory },
  { default: statistics },
  { LISTENING_GENRES_SQL },
] = await setupIsolatedBackend(
  "library-statistics",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/downloadHistory.ts"),
  () => import("../../backend/routes/library/handlers/statistics.ts"),
  () => import("../../backend/services/libraryStatistics.ts"),
);

afterAll(() => cleanupIsolatedState(state));

type Stats = {
  library: {
    totals: { files: number; tracks: number; albums: number; artists: number; bytes: number };
    formats: { format: string; files: number; share: number; lossless: boolean }[];
    quality: { quality: string; files: number }[];
    genres: { name: string; tracks: number }[];
    artists: { name: string; tracks: number }[];
  };
  listening: {
    totals: { plays: number };
    artists: { name: string; plays: number }[];
    genres: { name: string; plays: number }[];
  } | null;
  downloads: {
    totals: { downloaded: number; rejected: number; failed: number };
    sources: { source: string; downloaded: number; rejected: number }[];
  } | null;
};

let file = 0;
function addTrack(
  artistName: string,
  title: string,
  genre: string,
  format: string,
  quality: Record<string, number>,
  available = true,
) {
  const artist = store.upsertLibraryArtist({
    identityKey: `artist:${artistName}`,
    name: artistName,
  });
  const album = store.upsertLibraryAlbum({
    identityKey: `album:${artistName}`,
    artistId: artist.id,
    title: `${artistName} Album`,
    albumArtist: artistName,
  });
  const mbid = `00000000-0000-4000-8000-${String(++file).padStart(12, "0")}`;
  const track = store.upsertLibraryTrack({
    identityKey: `recording:${mbid}`,
    mbid,
    title,
    artistName,
    metadata: { genres: [genre] },
  });
  store.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: file });
  store.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "aurral",
    path: `/music/${artistName}/${file} ${title}.${format}`,
    format,
    size: 1000,
    quality,
    available,
  });
  return mbid;
}

const untrue = addTrack("Burial", "Archangel", "Electronic", "flac", {
  bitsPerSample: 24,
  sampleRate: 96000,
});
addTrack("Burial", "Near Dark", "Electronic", "flac", { bitsPerSample: 16, sampleRate: 44100 });
addTrack("Burial", "Etched Headplate", "Ambient", "flac", { bitsPerSample: 16, sampleRate: 44100 });
const souvlaki = addTrack("Slowdive", "Alison", "Shoegaze", "mp3", { bitrate: 320000 });
addTrack("Slowdive", "Gone", "Shoegaze", "flac", { bitsPerSample: 16 }, false);

for (const [id, name] of [
  [1, "listener"],
  [2, "admin"],
] as const) {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, 'hash')").run(id, name);
}
const play = db.prepare(
  `INSERT INTO play_events (user_id, track_id, title, artist, track_mbid, duration_ms, played_at, source, created_at)
   VALUES (?, ?, ?, ?, ?, 200000, ?, 'web', ?)`,
);
for (const [user, artist, mbid] of [
  [1, "Slowdive", souvlaki],
  [1, "Slowdive", souvlaki],
  [1, "Burial", untrue],
  [2, "Burial", untrue],
] as const) {
  play.run(user, mbid, "Song", artist, mbid, Date.now(), Date.now());
}
const job = (id: string) => ({ id, artistName: "Burial", trackName: "Archangel" });
recordDownloadHistory("downloaded", job("a"), { source: "slskd" });
recordDownloadHistory("upgraded", job("b"), { source: "plugin:tidal" });
recordDownloadHistory("rejected", job("c"), { source: "slskd", reason: "damaged audio" });

const read = async (user?: ReturnType<typeof testUser>) => {
  const response = await signedInAs(user).route("/", statistics).request("/library/statistics");
  return { status: response.status, body: (await response.json()) as Stats };
};

test("Library statistics count available files by format, quality, genre, and artist", async () => {
  const { library } = (await read(testUser(1))).body;
  assert.deepEqual(
    [library.totals.files, library.totals.tracks, library.totals.albums, library.totals.artists],
    [4, 4, 2, 2],
  );
  assert.deepEqual(
    library.formats.map(({ format, files, share, lossless }) => [format, files, share, lossless]),
    [
      ["flac", 3, 75, true],
      ["mp3", 1, 25, false],
    ],
  );
  assert.deepEqual(
    library.quality.map(({ quality, files }) => [quality, files]),
    [
      ["hires", 1],
      ["cd", 2],
      ["lossy", 1],
    ],
  );
  assert.deepEqual(
    library.genres.map(({ name, tracks }) => [name, tracks]),
    [
      ["Electronic", 2],
      ["Ambient", 1],
      ["Shoegaze", 1],
    ],
  );
  assert.deepEqual(
    library.artists.map(({ name, tracks }) => [name, tracks]),
    [
      ["Burial", 3],
      ["Slowdive", 1],
    ],
  );
});

test("listening is the signed-in user's own, and download sources are for admins only", async () => {
  assert.equal((await read()).status, 401);

  const listener = (await read(testUser(1))).body;
  assert.equal(listener.downloads, null);
  assert.equal(listener.listening?.totals.plays, 3);
  assert.deepEqual(
    listener.listening?.artists.map(({ name, plays }) => [name, plays]),
    [
      ["Slowdive", 2],
      ["Burial", 1],
    ],
  );
  assert.deepEqual(
    listener.listening?.genres.map(({ name, plays }) => [name, plays]),
    [
      ["Shoegaze", 2],
      ["Electronic", 1],
    ],
  );

  const admin = (await read(testUser(2, { role: "admin" }))).body;
  assert.equal(admin.listening?.totals.plays, 1);
  assert.deepEqual(admin.downloads?.totals, { downloaded: 2, rejected: 1, failed: 0 });
  assert.deepEqual(
    admin.downloads?.sources.map(({ source, downloaded, rejected }) => [
      source,
      downloaded,
      rejected,
    ]),
    [
      ["plugin:tidal", 1, 0],
      ["slskd", 1, 1],
    ],
  );
});

test("listening genres start from the user's plays, so a large Library stays fast", () => {
  const plan = db
    .prepare<[number, number], { detail: string }>(`EXPLAIN QUERY PLAN ${LISTENING_GENRES_SQL}`)
    .all(1, 15)
    .map((row) => row.detail);
  // Plays are read once, then each track and its genres by index: never a play scan per genre row.
  assert.equal(plan.filter((detail) => /play_events/.test(detail)).length, 1);
  assert.ok(
    plan.some((detail) =>
      /SEARCH track USING (COVERING )?INDEX idx_library_tracks_mbid/.test(detail),
    ),
  );
  assert.ok(plan.some((detail) => /SEARCH genre USING PRIMARY KEY/.test(detail)));
  assert.ok(
    plan.findIndex((detail) => /play_events/.test(detail)) <
      plan.findIndex((detail) => /SEARCH genre/.test(detail)),
  );
});
