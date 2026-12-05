import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, test } from "vite-plus/test";
import {
  cleanupIsolatedState,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [state, { db }, scan] = await setupIsolatedBackend(
  "audio-check-scan",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/services/audioIntegrityScan.ts"),
);

let folder = "";
let good = Buffer.alloc(0);

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "aurral-audio-check-"));
  const source = path.join(folder, "source.flac");
  await promisify(execFile)("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi"],
    ...["-i", "anoisesrc=d=2:c=pink:a=0.3", "-ac", "2", "-sample_fmt", "s16", source],
  ]);
  good = await readFile(source);
});

beforeEach(() => {
  resetDatabase(db);
  db.exec("DELETE FROM audio_integrity");
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await cleanupIsolatedState(state);
});

const damaged = () => {
  const copy = Buffer.from(good);
  const at = Math.floor(copy.length * 0.6);
  copy[at] = copy[at]! ^ 0x5a;
  return copy;
};

let nextKey = 0;
async function addLibraryFile(name: string, content: Buffer) {
  const filePath = path.join(folder, name);
  await writeFile(filePath, content);
  const now = Date.now();
  const key = ++nextKey;
  const artistId = db
    .prepare(
      "INSERT INTO library_artists (identity_key, name, created_at, updated_at) VALUES (?, 'Noise', ?, ?)",
    )
    .run(`artist:${key}`, now, now).lastInsertRowid;
  const albumId = db
    .prepare(
      "INSERT INTO library_albums (identity_key, artist_id, title, created_at, updated_at) VALUES (?, ?, 'Static', ?, ?)",
    )
    .run(`album:${key}`, artistId, now, now).lastInsertRowid;
  const trackId = db
    .prepare(
      "INSERT INTO library_tracks (identity_key, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run(`track:${key}`, name, now, now).lastInsertRowid;
  await syncMediaRow(filePath, Number(trackId), Number(albumId));
  return filePath;
}

async function syncMediaRow(filePath: string, trackId?: number, albumId?: number) {
  const { size, mtimeMs } = await stat(filePath);
  if (trackId) {
    db.prepare(
      `INSERT INTO library_media_files (track_id, album_id, source, path, size, mtime_ms, available, created_at, updated_at)
       VALUES (?, ?, 'aurral', ?, ?, ?, 1, ?, ?)`,
    ).run(trackId, albumId, filePath, size, mtimeMs, Date.now(), Date.now());
  } else {
    db.prepare("UPDATE library_media_files SET size = ?, mtime_ms = ? WHERE path = ?").run(
      size,
      mtimeMs,
      filePath,
    );
  }
}

test("the Library check finds damaged files once, and a replaced file leaves the list", async () => {
  await addLibraryFile("good.flac", good);
  const bad = await addLibraryFile("bad.flac", damaged());
  // A friend's file is in their Library, not on this disk, so it is never checked.
  db.prepare(
    `INSERT INTO library_media_files (track_id, album_id, source, path, size, available, created_at, updated_at)
     SELECT track_id, album_id, 'friend', 'friend://grant/1/1', 10, 1, 0, 0 FROM library_media_files LIMIT 1`,
  ).run();

  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 2);
  let check = scan.describeAudioCheck();
  assert.equal(check.total, 2);
  assert.equal(check.checked, 2);
  assert.equal(check.damaged, 1);
  assert.equal(check.running, false);
  assert.ok(check.finishedAt);
  assert.deepEqual(
    check.damagedFiles.map((file) => [file.path, file.trackTitle, file.artistName]),
    [[bad, "bad.flac", "Noise"]],
  );

  // nothing changed, so nothing is checked again
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 0);

  // a replacement download changes the file: it is pending again and no longer listed as damaged
  await writeFile(bad, good);
  await syncMediaRow(bad);
  check = scan.describeAudioCheck();
  assert.equal(check.damaged, 0);
  assert.equal(check.remaining, 1);
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 1);
  assert.equal(scan.describeAudioCheck().damaged, 0);
});

test("a paused check does nothing until resumed, and Check again rechecks one file", async () => {
  const bad = await addLibraryFile("bad.flac", damaged());
  scan.setAudioCheckPaused(true);
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 0);
  assert.equal(scan.describeAudioCheck().paused, true);

  scan.setAudioCheckPaused(false);
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 1);
  assert.equal(scan.describeAudioCheck().damaged, 1);

  assert.equal((await scan.recheckLibraryFile(bad))?.status, "damaged");
  assert.equal(await scan.recheckLibraryFile(path.join(folder, "not-in-library.flac")), null);

  scan.restartAudioCheck();
  const restarted = scan.describeAudioCheck();
  assert.equal(restarted.checked, 0);
  assert.equal(restarted.remaining, 1);
});

test("a download's checked file is skipped until it changes or a fresh check starts", async () => {
  const downloaded = await addLibraryFile("downloaded.flac", good);
  await scan.rememberCheckedDownload(downloaded);
  assert.equal(scan.describeAudioCheck().remaining, 0);
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 0);

  // a download is saved before the Library indexes it, and the slice's cleanup keeps it
  const unindexed = path.join(folder, "not-indexed-yet.flac");
  await writeFile(unindexed, good);
  await scan.rememberCheckedDownload(unindexed);
  await scan.runAudioCheckSlice({ sliceMs: 60_000 });
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM audio_integrity WHERE path = ?").pluck().get(unindexed),
    1,
  );

  // a changed file is checked again
  await writeFile(downloaded, damaged());
  await syncMediaRow(downloaded);
  assert.equal(await scan.runAudioCheckSlice({ sliceMs: 60_000 }), 1);
  assert.equal(scan.describeAudioCheck().damaged, 1);

  // so is every download after a fresh check starts
  await writeFile(downloaded, good);
  await syncMediaRow(downloaded);
  await scan.rememberCheckedDownload(downloaded);
  scan.restartAudioCheck();
  assert.equal(scan.describeAudioCheck().remaining, 1);
});
