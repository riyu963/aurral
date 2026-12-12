import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";

const [state, { db }] = await setupIsolatedBackend(
  "download-history",
  () => import("../../backend/config/db-sqlite.ts"),
);

afterAll(() => cleanupIsolatedState(state));

const RECORDING = "73333333-3333-4333-8333-333333333333";
const OTHER_RECORDING = "74444444-4444-4444-8444-444444444444";
const RELEASE_GROUP = "72222222-2222-4222-8222-222222222222";
const FILE = "/music/Artist/Album/01 Song.flac";

// What Aurral remembered before the history existed: a finished job, a failed one, a Soulseek
// rejection of the finished job, and a file reused from the Library, which wasn't a download.
const job = db.prepare(`
  INSERT INTO download_jobs (id, artist_name, track_name, album_name, album_mbid, track_mbid,
    owner_id, status, final_path, error, created_at, completed_at, download_source,
    download_client, remote_username, remote_filename, quality_format, reused_library_file)
  VALUES (@id, 'Artist', @track, 'Album', @album, @recording, 'owner', @status, @path, @error,
    @at, @at, @source, @source, @user, @remoteFile, @format, @reused)
`);
const remembered = {
  album: RELEASE_GROUP,
  recording: RECORDING,
  error: null,
  user: null,
  remoteFile: null,
  format: null,
  reused: 0,
};
job.run({
  ...remembered,
  id: "done-job",
  track: "Song",
  status: "done",
  path: FILE,
  at: 1000,
  source: "slskd",
  user: "musiclover42",
  remoteFile: "Album\\01 Song.flac",
  format: "flac",
});
job.run({
  ...remembered,
  id: "failed-job",
  track: "Missing",
  recording: OTHER_RECORDING,
  status: "failed",
  path: null,
  error: "No source had it",
  at: 2000,
  source: "usenet",
});
job.run({
  ...remembered,
  id: "reused-job",
  track: "Song",
  status: "done",
  path: FILE,
  at: 3000,
  source: "slskd",
  reused: 1,
});
db.prepare(`
  INSERT INTO slskd_transfer_history (id, job_id, username, remote_filename, status, reason,
    artist_name, track_name, album_name, created_at)
  VALUES ('t1', 'done-job', 'baduploader', 'x\\01 Song.mp3', 'validation_failed',
    'downloaded file contradicts the requested recording', 'Artist', 'Song', 'Album', 500)
`).run();

const { recordAlbumFileRejections, recordDownloadHistory } =
  await import("../../backend/services/downloadHistory.ts");
const { api } = await import("../../backend/routes/api.ts");
const {
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryMediaFile,
  upsertLibraryTrack,
} = await import("../../backend/services/libraryMediaStore.ts");

const artist = upsertLibraryArtist({ identityKey: "artist:history", name: "Artist" });
const album = upsertLibraryAlbum({
  identityKey: `release-group:${RELEASE_GROUP}`,
  mbid: RELEASE_GROUP,
  releaseGroupMbid: RELEASE_GROUP,
  artistId: artist.id,
  title: "Album",
  albumArtist: "Artist",
});
const track = upsertLibraryTrack({
  identityKey: `recording:${RECORDING}`,
  mbid: RECORDING,
  title: "Song",
  artistName: "Artist",
});
linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
upsertLibraryMediaFile({
  trackId: track.id,
  albumId: album.id,
  source: "aurral",
  path: FILE,
  format: "flac",
  size: 7,
});

const asUser = signedInAs(testUser(1)).route("/", api);
const asAdmin = signedInAs(testUser(1, { role: "admin" })).route("/", api);

type Entry = {
  event: string;
  source: string | null;
  username: string | null;
  remoteFile: string | null;
  releaseTitle: string | null;
  track: string | null;
  reason: string | null;
};
const history = async (path: string) => {
  const response = await asAdmin.request(path);
  assert.equal(response.status, 200);
  return ((await response.json()) as { entries: Entry[] }).entries;
};

test("the download history keeps what Aurral remembered, records new outcomes, and is admin-only", async () => {
  assert.equal((await asUser.request(`/library/tracks/${track.id}/download-history`)).status, 403);
  assert.equal((await asUser.request(`/library/albums/${album.id}/download-history`)).status, 403);

  // jobs that are cleared later stay in the history
  db.prepare("DELETE FROM download_jobs").run();

  assert.deepEqual(
    (await history(`/library/tracks/${track.id}/download-history`)).map((entry) => [
      entry.event,
      entry.source,
      entry.username,
      entry.remoteFile,
    ]),
    [
      ["downloaded", "slskd", "musiclover42", "Album\\01 Song.flac"],
      ["rejected", "slskd", "baduploader", "x\\01 Song.mp3"],
    ],
  );

  // a new rejection names only its own candidate, never the job's earlier attempt
  const upgradeJob = {
    id: "upgrade-job",
    artistName: "Artist",
    trackName: "Song",
    albumName: "Album",
    albumMbid: RELEASE_GROUP,
    releaseMbid: null,
    trackMbid: RECORDING,
    downloadSource: "slskd",
    downloadClient: "slskd",
    releaseTitle: null,
    indexerName: null,
    remoteUsername: "musiclover42",
    remoteFilename: "Album\\01 Song.flac",
  };
  recordDownloadHistory("rejected", upgradeJob, {
    source: "usenet",
    releaseTitle: "Artist - Album (2019) [FLAC]",
    reason: "downloaded file has damaged audio",
  });
  recordDownloadHistory("upgraded", upgradeJob, {
    finalPath: FILE,
    quality: { format: "flac", bitrateKbps: 1010, sampleRate: 48000, bitDepth: 24 },
  });

  const trackHistory = await history(`/library/tracks/${track.id}/download-history`);
  assert.deepEqual(
    trackHistory
      .slice(0, 2)
      .map((entry) => [entry.event, entry.source, entry.username, entry.releaseTitle]),
    [
      ["upgraded", "slskd", "musiclover42", null],
      ["rejected", "usenet", null, "Artist - Album (2019) [FLAC]"],
    ],
  );

  // the album also shows outcomes for its tracks that never reached the Library
  assert.deepEqual(
    (await history(`/library/albums/${album.id}/download-history`)).map((entry) => [
      entry.event,
      entry.track,
    ]),
    [
      ["upgraded", "Song"],
      ["rejected", "Song"],
      ["failed", "Missing"],
      ["downloaded", "Song"],
      ["rejected", "Song"],
    ],
  );

  // a rejected album file names the Soulseek user and the file from the folder it came from
  recordAlbumFileRejections(
    { user: "foldersharer", files: [{ jobId: "upgrade-job", file: "Album\\01 Song.flac" }] },
    "slskd",
    [upgradeJob],
    [{ jobId: "upgrade-job", reason: "downloaded file does not decode cleanly" }],
  );
  const [latest] = await history(`/library/tracks/${track.id}/download-history`);
  assert.deepEqual(
    [latest?.event, latest?.source, latest?.username, latest?.remoteFile, latest?.reason],
    [
      "rejected",
      "slskd",
      "foldersharer",
      "Album\\01 Song.flac",
      "downloaded file does not decode cleanly",
    ],
  );
});
