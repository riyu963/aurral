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

type Listening = {
  totals: { plays: number };
  artists: { id: number | null; name: string; plays: number }[];
  genres: { name: string; plays: number }[];
};

type Stats = {
  library: {
    totals: { files: number; tracks: number; albums: number; artists: number; bytes: number };
    formats: { format: string; files: number; share: number; lossless: boolean }[];
    quality: { quality: string; files: number }[];
    genres: { name: string; tracks: number }[];
    artists: { id: number; name: string; tracks: number }[];
  };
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
// A friend's copy of a song is in their Library, not this one, so it counts nowhere.
db.prepare(
  `INSERT INTO library_media_files (track_id, album_id, source, path, format, size, available, created_at, updated_at)
   SELECT track_id, album_id, 'friend', 'friend://grant/1/1', 'ogg', 1000, 1, 0, 0
   FROM library_media_files LIMIT 1`,
).run();

for (const [id, name] of [
  [1, "listener"],
  [2, "admin"],
  [3, "other"],
] as const) {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, 'hash')").run(id, name);
}
const play = db.prepare(
  `INSERT INTO play_events (user_id, track_id, title, artist, track_mbid, duration_ms, played_at, source, created_at)
   VALUES (?, ?, ?, ?, ?, 200000, ?, 'web', ?)`,
);
const DAY = 24 * 60 * 60 * 1000;
for (const [user, artist, mbid, daysAgo] of [
  [1, "Slowdive", souvlaki, 0],
  [1, "Slowdive", souvlaki, 0],
  [1, "Burial", untrue, 0],
  [1, "Burial", untrue, 100],
  [2, "Burial", untrue, 0],
] as const) {
  const at = Date.now() - daysAgo * DAY;
  play.run(user, mbid, "Song", artist, mbid, at, at);
}
const BURIAL_MBID = "9ddce51c-2b75-4b3e-ac8c-1db09e7c89c6";
db.prepare("UPDATE library_artists SET mbid = ? WHERE name = 'Burial'").run(BURIAL_MBID);
const artistIds = new Map(
  db
    .prepare<[], { name: string; id: number }>("SELECT name, id FROM library_artists")
    .all()
    .map(({ name, id }) => [name, id]),
);
// User 3: Burial under another name but with Burial's MusicBrainz id, Slowdive in lower case, and
// Mogwai, who isn't in the Library.
const playWithArtistMbid = db.prepare(
  `INSERT INTO play_events (user_id, track_id, title, artist, artist_mbid, duration_ms, played_at, source, created_at)
   VALUES (3, 't', 'Song', ?, ?, 200000, ?, 'web', ?)`,
);
for (const [artist, artistMbid, times] of [
  ["Burial (Hyperdub)", BURIAL_MBID, 3],
  ["slowdive", null, 2],
  ["Mogwai", null, 1],
] as const) {
  for (let i = 0; i < times; i++)
    playWithArtistMbid.run(artist, artistMbid, Date.now(), Date.now());
}
const job = (id: string) => ({ id, artistName: "Burial", trackName: "Archangel" });
recordDownloadHistory("downloaded", job("a"), { source: "slskd" });
recordDownloadHistory("upgraded", job("b"), { source: "plugin:tidal" });
recordDownloadHistory("rejected", job("c"), { source: "slskd", reason: "damaged audio" });

const read = async (user?: ReturnType<typeof testUser>) => {
  const response = await signedInAs(user).route("/", statistics).request("/library/statistics");
  return { status: response.status, body: (await response.json()) as Stats };
};

const listening = async (user?: ReturnType<typeof testUser>, range?: string) => {
  const response = await signedInAs(user)
    .route("/", statistics)
    .request(`/library/statistics/listening${range ? `?range=${range}` : ""}`);
  return { status: response.status, body: (await response.json()) as Listening };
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
    library.artists.map(({ id, name, tracks }) => [id, name, tracks]),
    [
      [artistIds.get("Burial"), "Burial", 3],
      [artistIds.get("Slowdive"), "Slowdive", 1],
    ],
  );
});

test("listening is the signed-in user's own, and download sources are for admins only", async () => {
  assert.equal((await read()).status, 401);
  assert.equal((await listening()).status, 401);
  assert.equal((await read(testUser(1))).body.downloads, null);

  // A range counts only plays inside it; all time counts the play from 100 days ago too.
  const listener = (await listening(testUser(1), "30d")).body;
  assert.equal(listener.totals.plays, 3);
  assert.deepEqual(
    listener.artists.map(({ name, plays }) => [name, plays]),
    [
      ["Slowdive", 2],
      ["Burial", 1],
    ],
  );
  assert.deepEqual(
    listener.genres.map(({ name, plays }) => [name, plays]),
    [
      ["Shoegaze", 2],
      ["Electronic", 1],
    ],
  );
  const allTime = (await listening(testUser(1))).body;
  assert.equal(allTime.totals.plays, 4);
  assert.deepEqual(
    allTime.artists.map(({ name, plays }) => [name, plays]),
    [
      ["Burial", 2],
      ["Slowdive", 2],
    ],
  );
  assert.equal((await listening(testUser(1), "90d")).body.totals.plays, 3);
  assert.equal((await listening(testUser(1), "180d")).body.totals.plays, 4);
  assert.equal((await listening(testUser(1), "2d")).status, 400);

  // Each played artist links to its Library artist: by MusicBrainz id, else by name.
  assert.deepEqual(
    (await listening(testUser(3))).body.artists.map(({ id, name }) => [name, id]),
    [
      ["Burial (Hyperdub)", artistIds.get("Burial")],
      ["slowdive", artistIds.get("Slowdive")],
      ["Mogwai", null],
    ],
  );

  const admin = (await read(testUser(2, { role: "admin" }))).body;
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
    .prepare<[number, number, number], { detail: string }>(
      `EXPLAIN QUERY PLAN ${LISTENING_GENRES_SQL}`,
    )
    .all(1, 0, 15)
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
