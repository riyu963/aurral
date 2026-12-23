import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, test } from "vite-plus/test";
import {
  checkAudioIntegrity,
  checkDownloadedAudio,
} from "../../backend/services/audioIntegrity.ts";
import {
  POST_DOWNLOAD_DECISIONS,
  validateDownloadedTrackFile,
} from "../../backend/services/trackMatching/index.ts";

const run = promisify(execFile);
let folder = "";
const encoded = new Map<string, Buffer>();

// Noise compresses like real music, so a flipped byte lands in residual data, not a constant block.
async function encode(extension: string, codecArgs: string[]) {
  const file = path.join(folder, `source${extension}`);
  await run("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi"],
    ...["-i", "anoisesrc=d=4:c=pink:a=0.3", "-ac", "2", ...codecArgs, file],
  ]);
  encoded.set(extension, await readFile(file));
}

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "aurral-audio-integrity-"));
  await encode(".flac", ["-sample_fmt", "s16"]);
  await encode(".mp3", ["-b:a", "192k"]);
  await encode(".opus", ["-b:a", "96k"]);
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const flipByte = (buf: Buffer, at = 0.6) => {
  const copy = Buffer.from(buf);
  const offset = Math.floor(copy.length * at);
  copy[offset] = copy[offset]! ^ 0x5a;
  return copy;
};
const insert = (buf: Buffer, at: number, extra: Buffer) =>
  Buffer.concat([
    buf.subarray(0, Math.floor(buf.length * at)),
    extra,
    buf.subarray(Math.floor(buf.length * at)),
  ]);
const garbage = Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 37 + 11) & 0xff));

const zeroFlacMd5 = (buf: Buffer) => {
  const copy = Buffer.from(buf);
  copy.fill(0, 8 + 18, 8 + 34); // STREAMINFO is the first block: "fLaC" + 4-byte header
  return copy;
};

const CASES: [name: string, extension: string, damage: (buf: Buffer) => Buffer, status: string][] =
  [
    ["a good FLAC", ".flac", (buf) => buf, "ok"],
    ["a FLAC with one flipped byte", ".flac", (buf) => flipByte(buf), "damaged"],
    [
      "a FLAC without its stored MD5 and one flipped byte",
      ".flac",
      (buf) => flipByte(zeroFlacMd5(buf)),
      "damaged",
    ],
    ["a cut-off FLAC", ".flac", (buf) => buf.subarray(0, Math.floor(buf.length * 0.7)), "damaged"],
    ["a FLAC with junk appended", ".flac", (buf) => Buffer.concat([buf, garbage]), "ok"],
    ["a good MP3", ".mp3", (buf) => buf, "ok"],
    [
      "a cut-off MP3",
      ".mp3",
      (buf) => buf.subarray(0, Math.floor(buf.length * 0.7) + 3),
      "damaged",
    ],
    ["an MP3 with garbage inside the audio", ".mp3", (buf) => insert(buf, 0.5, garbage), "damaged"],
    ["an MP3 with junk appended", ".mp3", (buf) => Buffer.concat([buf, garbage]), "ok"],
    ["a good Opus", ".opus", (buf) => buf, "ok"],
    ["an Opus with one flipped byte", ".opus", (buf) => flipByte(buf), "damaged"],
    ["a cut-off Opus", ".opus", (buf) => buf.subarray(0, Math.floor(buf.length * 0.7)), "damaged"],
    ["an empty file", ".flac", () => Buffer.alloc(0), "damaged"],
    ["text named .flac", ".flac", () => Buffer.from("not audio at all"), "damaged"],
  ];

test.each(CASES)("%s is judged correctly", async (name, extension, damage, status) => {
  const file = path.join(folder, `${name.replace(/\W+/g, "-")}${extension}`);
  await writeFile(file, damage(encoded.get(extension)!));
  const checked = await checkAudioIntegrity(file);
  assert.equal(checked.status, status, `${name}: ${checked.reason ?? checked.notes.join("; ")}`);
  if (status === "damaged") assert.ok(checked.reason);
});

const wrongFlacMd5 = (buf: Buffer) => {
  const copy = Buffer.from(buf);
  copy[8 + 18] = copy[8 + 18]! ^ 0xff;
  return copy;
};

test("a download whose audio doesn't match its stored MD5 fails validation, though every frame is intact", async () => {
  const file = path.join(folder, "download.flac");
  await writeFile(file, wrongFlacMd5(encoded.get(".flac")!));
  const validation = await validateDownloadedTrackFile({
    request: { artistName: "Pink Noise", trackName: "Noise", durationMs: 4000 },
    filePath: file,
    source: "slskd",
    options: { manualSelection: true },
  });
  assert.equal(validation.decision, POST_DOWNLOAD_DECISIONS.FAILED);
  assert.match(String(validation.reason), /doesn't match the file's own checksum/);
});

test("a download is checked again only once its file changes", async () => {
  const file = path.join(folder, "recheck.flac");
  await writeFile(file, encoded.get(".flac")!);
  assert.equal((await checkDownloadedAudio(file)).status, "clean");
  await writeFile(file, flipByte(encoded.get(".flac")!));
  await utimes(file, new Date(), new Date(Date.now() + 5000));
  assert.equal((await checkDownloadedAudio(file)).status, "corrupt");
});

test("simultaneous checks of one file share one check", async () => {
  const file = path.join(folder, "shared.flac");
  await writeFile(file, encoded.get(".flac")!);
  const [first, second] = await Promise.all([
    checkDownloadedAudio(file),
    checkDownloadedAudio(file),
  ]);
  assert.equal(first.status, "clean");
  assert.equal(first, second);
});
