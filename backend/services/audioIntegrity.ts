// Audio integrity: tells a damaged music file from a good one without trusting its tags.
//
// FLAC: every frame's CRC-8 and CRC-16 is checked, with each frame's end found by reading its
// subframes (so a frame can't hide inside another), sample positions must run on without gaps, and
// the decoded audio is compared with the MD5 the encoder stored. MP3: frames must chain without
// garbage between them and match the Xing/Info frame count. Ogg (Vorbis, Opus, Ogg FLAC): every
// page's CRC-32 and sequence number. Every format is then decoded by ffmpeg and must decode to its
// full length without more than a few decoder errors.
//
// Junk that isn't audio (stray tags, padding, bytes appended by a downloader) is ignored and
// stripped before decoding: a file is damaged only when its music is.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const FFMPEG_TIMEOUT_MS = 180_000;
// A walked file is read into memory in the download worker, which shares a 512 MB heap with
// downloads. Larger files are checked by ffmpeg alone, which streams them.
const MAX_WALK_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_DECODER_ERRORS = 3;

export type AudioIntegrityStatus = "ok" | "damaged" | "skipped";
export type AudioIntegrityResult = {
  status: AudioIntegrityStatus;
  reason: string | null;
  notes: string[];
};

const result = (
  status: AudioIntegrityStatus,
  reason: string | null = null,
  notes: string[] = [],
): AudioIntegrityResult => ({ status, reason, notes });

// ------------------------------------------------------------------ CRCs

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
const CRC32 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  CRC8[i] = c;
  let d = i << 8;
  for (let b = 0; b < 8; b++) d = d & 0x8000 ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
  CRC16[i] = d;
  let r = i << 24;
  for (let b = 0; b < 8; b++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  CRC32[i] = r >>> 0;
}

function crc8(buf: Buffer, start: number, end: number) {
  let c = 0;
  for (let i = start; i < end; i++) c = CRC8[c ^ buf[i]!]!;
  return c;
}

function crc16(buf: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++)
    crc = ((crc << 8) ^ CRC16[((crc >> 8) ^ buf[i]!) & 0xff]!) & 0xffff;
  return crc;
}

/** Ogg page CRC-32 (not reflected, zero start), computed as if the stored CRC field were zero. */
function oggCrc(buf: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = i >= start + 22 && i < start + 26 ? 0 : buf[i]!;
    crc = ((crc << 8) ^ CRC32[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  }
  return crc;
}

const formatTime = (samples: number, rate: number) => {
  const seconds = Math.max(0, samples / (rate || 44100));
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
};

const firstProblem = (problems: string[]) =>
  problems[0]! + (problems.length > 1 ? ` (+${problems.length - 1} more)` : "");

const junkNote = (bytes: number) => (bytes ? [`${bytes} bytes of non-audio data ignored`] : []);

// ------------------------------------------------------------------ FLAC

const FLAC_SAMPLE_RATES = [
  0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000,
];
const FLAC_SAMPLE_SIZES = [0, 8, 12, -1, 16, 20, 24, 32];

type StreamInfo = {
  maxBlock: number;
  sampleRate: number;
  channels: number;
  bps: number;
  totalSamples: number;
  md5: string | null;
  audioStart: number;
};

type FrameHeader = {
  start: number;
  headerEnd: number;
  sample: number;
  blocksize: number;
  chCode: number;
  bps: number;
};

function readStreamInfo(buf: Buffer): StreamInfo | null {
  // an ID3 tag may sit in front of the FLAC marker
  const at = buf.subarray(0, Math.min(buf.length, 4 << 20)).indexOf("fLaC");
  if (at < 0) return null;
  let p = at + 4;
  let info: Omit<StreamInfo, "audioStart"> | null = null;
  for (;;) {
    if (p + 4 > buf.length) return null;
    const last = buf[p]! & 0x80;
    const type = buf[p]! & 0x7f;
    const length = buf.readUIntBE(p + 1, 3);
    if (type === 0 && length >= 34 && p + 4 + 34 <= buf.length) {
      const s = p + 4;
      const md5 = buf.subarray(s + 18, s + 34).toString("hex");
      info = {
        maxBlock: buf.readUInt16BE(s + 2),
        sampleRate: (buf[s + 10]! << 12) | (buf[s + 11]! << 4) | (buf[s + 12]! >> 4),
        channels: ((buf[s + 12]! >> 1) & 7) + 1,
        bps: (((buf[s + 12]! & 1) << 4) | (buf[s + 13]! >> 4)) + 1,
        totalSamples: (buf[s + 13]! & 15) * 2 ** 32 + buf.readUInt32BE(s + 14),
        md5: /^0+$/.test(md5) ? null : md5,
      };
    }
    p += 4 + length;
    if (last) break;
  }
  if (!info || p > buf.length) return null;
  return { ...info, audioStart: p };
}

function readUtf8Number(buf: Buffer, p: number) {
  const first = buf[p];
  if (first === undefined) return null;
  if (first < 0x80) return { value: first, length: 1 };
  let length = 0;
  while (length < 8 && first & (0x80 >> length)) length++;
  if (length < 2 || length > 7) return null;
  let value = length === 7 ? 0 : first & (0x7f >> length);
  for (let i = 1; i < length; i++) {
    const next = buf[p + i];
    if (next === undefined || (next & 0xc0) !== 0x80) return null;
    value = value * 64 + (next & 0x3f);
  }
  return { value, length };
}

/** A frame header at p that is valid and consistent with STREAMINFO, or null. */
function frameHeader(buf: Buffer, p: number, info: StreamInfo): FrameHeader | null {
  if (p + 4 >= buf.length || buf[p] !== 0xff || (buf[p + 1]! & 0xfe) !== 0xf8) return null;
  const variable = buf[p + 1]! & 1;
  const bsCode = buf[p + 2]! >> 4;
  const srCode = buf[p + 2]! & 15;
  const chCode = buf[p + 3]! >> 4;
  const ssCode = (buf[p + 3]! >> 1) & 7;
  if (bsCode === 0 || srCode === 15 || chCode > 10 || ssCode === 3 || buf[p + 3]! & 1) return null;
  const number = readUtf8Number(buf, p + 4);
  if (!number) return null;
  let q = p + 4 + number.length;
  if (q + 3 >= buf.length) return null;
  let blocksize: number;
  if (bsCode === 1) blocksize = 192;
  else if (bsCode <= 5) blocksize = 576 << (bsCode - 2);
  else if (bsCode === 6) blocksize = buf[q++]! + 1;
  else if (bsCode === 7) {
    blocksize = ((buf[q]! << 8) | buf[q + 1]!) + 1;
    q += 2;
  } else blocksize = 256 << (bsCode - 8);
  let rate = FLAC_SAMPLE_RATES[srCode] ?? 0;
  if (srCode === 12) rate = buf[q++]! * 1000;
  else if (srCode === 13) {
    rate = (buf[q]! << 8) | buf[q + 1]!;
    q += 2;
  } else if (srCode === 14) {
    rate = ((buf[q]! << 8) | buf[q + 1]!) * 10;
    q += 2;
  }
  if (q >= buf.length) return null;
  if (srCode !== 0 && rate !== info.sampleRate) return null;
  if ((chCode <= 7 ? chCode + 1 : 2) !== info.channels) return null;
  if (ssCode !== 0 && FLAC_SAMPLE_SIZES[ssCode] !== info.bps) return null;
  if (crc8(buf, p, q) !== buf[q]) return null;
  return {
    start: p,
    headerEnd: q + 1,
    sample: variable ? number.value : number.value * info.maxBlock,
    blocksize,
    chCode,
    bps: ssCode === 0 ? info.bps : FLAC_SAMPLE_SIZES[ssCode]!,
  };
}

function nextFrameHeader(buf: Buffer, from: number, info: StreamInfo, afterSample?: number) {
  for (
    let i = buf.indexOf(0xff, from);
    i >= 0 && i < buf.length - 6;
    i = buf.indexOf(0xff, i + 1)
  ) {
    const header = frameHeader(buf, i, info);
    if (header && (afterSample === undefined || header.sample > afterSample)) return header;
  }
  return null;
}

const END_OF_FILE = Symbol("end of file");

/**
 * Where the frame that starts at `header` ends (after its CRC-16), found by reading its subframes
 * bit by bit: subframe headers, warm-up samples, LPC coefficients and Rice-coded residuals. Nothing
 * is decoded into audio; it only measures. Returns the end offset, -1 when the file stops inside
 * the frame, or null when the bits don't make a valid frame.
 */
function frameEnd(buf: Buffer, header: FrameHeader) {
  const limit = buf.length * 8;
  let bit = header.headerEnd * 8;
  const skip = (count: number) => {
    bit += count;
    if (bit > limit) throw END_OF_FILE;
  };
  const read = (count: number) => {
    if (bit + count > limit) throw END_OF_FILE;
    let value = 0;
    for (let done = 0; done < count;) {
      const offset = bit & 7;
      const take = Math.min(8 - offset, count - done);
      value = value * (1 << take) + ((buf[bit >>> 3]! >> (8 - offset - take)) & ((1 << take) - 1));
      bit += take;
      done += take;
    }
    return value;
  };
  const unary = () => {
    let zeros = 0;
    for (;;) {
      if (bit >= limit) throw END_OF_FILE;
      const offset = bit & 7;
      const rest = (buf[bit >>> 3]! << offset) & 0xff;
      if (rest === 0) {
        zeros += 8 - offset;
        bit += 8 - offset;
        continue;
      }
      const leading = Math.clz32(rest) - 24;
      bit += leading + 1;
      return zeros + leading;
    }
  };
  const residual = (order: number) => {
    const method = read(2);
    if (method > 1) return false;
    const parameterBits = method === 0 ? 4 : 5;
    const escape = method === 0 ? 15 : 31;
    const partitionOrder = read(4);
    const perPartition = header.blocksize >> partitionOrder;
    if (perPartition << partitionOrder !== header.blocksize || perPartition < order) return false;
    for (let i = 0; i < 1 << partitionOrder; i++) {
      const samples = i === 0 ? perPartition - order : perPartition;
      const parameter = read(parameterBits);
      if (parameter === escape) skip(samples * read(5));
      else
        for (let j = 0; j < samples; j++) {
          unary();
          skip(parameter);
        }
    }
    return true;
  };
  try {
    const { chCode } = header;
    const channels = chCode <= 7 ? chCode + 1 : 2;
    for (let channel = 0; channel < channels; channel++) {
      // the side channel of a stereo pair carries one extra bit
      const side =
        (chCode === 8 && channel === 1) ||
        (chCode === 9 && channel === 0) ||
        (chCode === 10 && channel === 1);
      let bps = header.bps + (side ? 1 : 0);
      if (read(1) !== 0) return null; // zero padding bit
      const type = read(6);
      if (read(1)) bps -= unary() + 1; // wasted bits per sample
      if (bps <= 0) return null;
      if (type === 0) skip(bps);
      else if (type === 1) skip(header.blocksize * bps);
      else if (type >= 8 && type <= 12) {
        const order = type - 8;
        skip(order * bps);
        if (!residual(order)) return null;
      } else if (type >= 32) {
        const order = (type & 31) + 1;
        skip(order * bps);
        const precision = read(4);
        if (precision === 15) return null;
        skip(5 + order * (precision + 1));
        if (!residual(order)) return null;
      } else return null;
    }
    const end = Math.ceil(bit / 8) + 2; // pad to a byte, then the CRC-16
    return end > buf.length ? -1 : end;
  } catch (error) {
    if (error === END_OF_FILE) return -1;
    throw error;
  }
}

/**
 * Walks every FLAC frame, checking its CRCs, sample positions and the total length, and skipping
 * bytes that aren't audio. `frames` holds the byte ranges of the good frames so a copy without the
 * junk can be decoded.
 */
export function walkFlac(buf: Buffer) {
  const info = readStreamInfo(buf);
  if (!info) {
    return {
      problems: ["not a readable FLAC file (no STREAMINFO)"],
      frames: [],
      junkBytes: 0,
      info,
    };
  }
  const problems: string[] = [];
  const frames: [number, number][] = [];
  let junkBytes = 0;
  let header = nextFrameHeader(buf, info.audioStart, info);
  if (!header) return { problems: ["no audio frames found"], frames, junkBytes, info };
  junkBytes += header.start - info.audioStart;
  const time = (samples: number) => formatTime(samples, info.sampleRate);
  let expected = 0;
  while (header) {
    if (header.sample > expected) {
      problems.push(`${time(header.sample - expected)} of audio missing at ${time(expected)}`);
    } else if (header.sample < expected) {
      problems.push(`frames out of order at ${time(header.sample)}`);
    }
    const end = frameEnd(buf, header);
    let next: FrameHeader | null;
    if (end === -1) {
      problems.push(`file ends partway through the frame at ${time(header.sample)} (cut off)`);
      next = null;
    } else if (end !== null && crc16(buf, header.start, end - 2) === buf.readUInt16BE(end - 2)) {
      frames.push([header.start, end]);
      // the next frame normally starts right here; anything before it is junk
      next = nextFrameHeader(buf, end, info, header.sample);
      junkBytes += (next ? next.start : buf.length) - end;
    } else {
      problems.push(`damaged frame at ${time(header.sample)}`);
      next = nextFrameHeader(buf, header.headerEnd, info, header.sample);
    }
    expected = Math.max(expected, header.sample + header.blocksize);
    header = next;
  }
  if (info.totalSamples && expected < info.totalSamples) {
    problems.push(`file ends early: ${time(expected)} of ${time(info.totalSamples)}`);
  }
  return { problems, frames, junkBytes, info };
}

// ------------------------------------------------------------------ MP3

const MP3_BITRATES: Record<string, number[]> = {
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

type Mp3Lock = { version: number; layer: number; srIdx: number };
type Mp3Frame = Mp3Lock & { length: number; rate: number; samples: number };

function mp3Frame(buf: Buffer, p: number, lock?: Mp3Lock): Mp3Frame | null {
  if (p + 4 > buf.length || buf[p] !== 0xff || (buf[p + 1]! & 0xe0) !== 0xe0) return null;
  const version = (buf[p + 1]! >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
  const layer = 4 - ((buf[p + 1]! >> 1) & 3);
  const brIdx = buf[p + 2]! >> 4;
  const srIdx = (buf[p + 2]! >> 2) & 3;
  if (version === 1 || layer === 4 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  if (lock && (lock.version !== version || lock.layer !== layer || lock.srIdx !== srIdx)) {
    return null;
  }
  const padding = (buf[p + 2]! >> 1) & 1;
  const table = version === 3 ? `1-${layer}` : layer === 1 ? "2-1" : "2-2";
  const kbps = MP3_BITRATES[table]![brIdx]!;
  const rate = MP3_RATES[version]![srIdx]!;
  const length =
    layer === 1
      ? (Math.floor((12 * kbps * 1000) / rate) + padding) * 4
      : Math.floor(((layer === 3 && version !== 3 ? 72 : 144) * kbps * 1000) / rate) + padding;
  const samples = layer === 1 ? 384 : layer === 3 && version !== 3 ? 576 : 1152;
  return { length, rate, samples, version, layer, srIdx };
}

/** First position from `from` where 4 frames line up in a row (one lone header could be chance). */
function mp3Chain(buf: Buffer, from: number, lock?: Mp3Lock) {
  for (
    let i = buf.indexOf(0xff, from);
    i >= 0 && i < buf.length - 4;
    i = buf.indexOf(0xff, i + 1)
  ) {
    const frame = mp3Frame(buf, i, lock);
    if (!frame) continue;
    let q = i;
    let count = 0;
    for (let next: Mp3Frame | null = frame; next && count < 4; count++) {
      q += next.length;
      if (q === buf.length) {
        count = 4; // a short file can end right after
        break;
      }
      next = mp3Frame(buf, q, frame);
    }
    if (count >= 4) return { at: i, frame };
  }
  return null;
}

/**
 * Walks MP3 frames. Junk before the first and after the last frame is ignored; garbage between
 * frames and frames missing against the Xing/Info count are damage. Null when no MP3 stream is found.
 */
export function walkMp3(buf: Buffer) {
  let start = 0;
  if (buf.subarray(0, 3).toString("latin1") === "ID3" && buf.length > 10) {
    start =
      10 +
      (((buf[6]! & 0x7f) << 21) |
        ((buf[7]! & 0x7f) << 14) |
        ((buf[8]! & 0x7f) << 7) |
        (buf[9]! & 0x7f));
  }
  const first = mp3Chain(buf, start);
  if (!first) return null;
  const lock = first.frame;
  const rate = first.frame.rate;
  const problems: string[] = [];
  const head = buf
    .subarray(first.at, first.at + Math.min(first.frame.length, 200))
    .toString("latin1");
  const xing = Math.max(head.indexOf("Xing"), head.indexOf("Info"));
  const xingFrames =
    xing >= 0 && first.at + xing + 12 <= buf.length && buf[first.at + xing + 7]! & 1
      ? buf.readUInt32BE(first.at + xing + 8)
      : null;
  let p = first.at;
  let frames = 0;
  let samples = 0;
  let end = p;
  while (p < buf.length) {
    const frame = mp3Frame(buf, p, lock);
    if (frame && p + frame.length <= buf.length) {
      frames++;
      samples += frame.samples;
      p += frame.length;
      end = p;
      continue;
    }
    if (frame) {
      problems.push(`last frame cut off at ${formatTime(samples, rate)}`);
      end = buf.length;
      break;
    }
    const next = mp3Chain(buf, p + 1, lock);
    if (!next) break; // only junk or tags after the last frame
    const tag = /^(TAG|ID3|APETAGEX|LYRICS)/.test(buf.subarray(p, p + 8).toString("latin1"));
    if (!tag) {
      problems.push(
        `${next.at - p} bytes of garbage inside the audio at ${formatTime(samples, rate)}`,
      );
    }
    p = next.at;
  }
  const audioFrames = xingFrames != null ? frames - 1 : frames; // the Info frame holds no audio
  if (xingFrames != null && audioFrames < xingFrames - 2 && xingFrames <= frames * 4) {
    const total = formatTime((samples / frames) * xingFrames, rate);
    problems.push(
      `audio missing: ${audioFrames} of ${xingFrames} frames (${formatTime(samples, rate)} of ${total})`,
    );
  }
  return { problems, start: first.at, end, junkBytes: first.at + (buf.length - end) };
}

// ------------------------------------------------------------------ Ogg

type OggStream = { seq: number; granule: number; eos: boolean; rate: number };

function oggPage(buf: Buffer, p: number) {
  if (p + 27 > buf.length) return "partial" as const;
  if (buf[p + 4] !== 0) return null; // only stream structure version 0 exists
  const segments = buf[p + 26]!;
  if (p + 27 + segments > buf.length) return "partial" as const;
  let body = 0;
  for (let i = 0; i < segments; i++) body += buf[p + 27 + i]!;
  const end = p + 27 + segments + body;
  if (end > buf.length) return "partial" as const;
  return {
    flags: buf[p + 5]!,
    granule: Number(buf.readBigInt64LE(p + 6)),
    serial: buf.readUInt32LE(p + 14),
    seq: buf.readUInt32LE(p + 18),
    crcOk: buf.readUInt32LE(p + 22) === oggCrc(buf, p, end),
    end,
    bodyStart: p + 27 + segments,
  };
}

function oggStreamRate(head: Buffer) {
  if (head.subarray(0, 8).toString("latin1") === "OpusHead") return 48000;
  if (head.length >= 16 && head.subarray(1, 7).toString("latin1") === "vorbis") {
    return head.readUInt32LE(12);
  }
  if (head.length >= 30 && head.subarray(1, 5).toString("latin1") === "FLAC") {
    return (head[27]! << 12) | (head[28]! << 4) | (head[29]! >> 4);
  }
  return 0;
}

/**
 * Walks every Ogg page: each page's CRC-32 must match, sequence numbers must run on without gaps,
 * and the file must not stop partway through a page. Bytes that aren't pages are skipped. Null
 * when the file holds no Ogg page.
 */
export function walkOgg(buf: Buffer) {
  const marker = Buffer.from("OggS");
  let pos = buf.indexOf(marker);
  if (pos < 0) return null;
  const problems: string[] = [];
  const pages: [number, number][] = [];
  const streams = new Map<number, OggStream>();
  let junkBytes = pos;
  const at = (stream: OggStream | undefined) =>
    stream?.rate && stream.granule > 0 ? ` at ${formatTime(stream.granule, stream.rate)}` : "";
  while (pos < buf.length) {
    if (!buf.subarray(pos, pos + 4).equals(marker)) {
      const next = buf.indexOf(marker, pos);
      junkBytes += (next < 0 ? buf.length : next) - pos;
      if (next < 0) break;
      pos = next;
      continue;
    }
    const page = oggPage(buf, pos);
    if (!page) {
      pos++;
      junkBytes++;
      continue;
    }
    if (page === "partial") {
      problems.push(
        `file ends partway through a page${at([...streams.values()].at(-1))} (cut off)`,
      );
      break;
    }
    const stream = streams.get(page.serial);
    if (!page.crcOk) {
      // a page of a stream being read, in the expected place: its data is damaged.
      // Anywhere else, "OggS" is just bytes inside junk.
      if (stream && page.seq > stream.seq && page.seq <= stream.seq + 4) {
        problems.push(`damaged page${at(stream)}`);
        stream.seq = page.seq;
        pos = page.end;
      } else {
        pos++;
        junkBytes++;
      }
      continue;
    }
    if (!stream) {
      const head = buf.subarray(page.bodyStart, Math.min(page.end, page.bodyStart + 40));
      streams.set(page.serial, {
        seq: page.seq,
        granule: page.granule,
        eos: Boolean(page.flags & 4),
        rate: oggStreamRate(head),
      });
    } else {
      if (page.seq > stream.seq + 1) {
        problems.push(`${page.seq - stream.seq - 1} page(s) missing${at(stream)}`);
      } else if (page.seq <= stream.seq) problems.push(`pages out of order${at(stream)}`);
      stream.seq = page.seq;
      if (page.granule > 0) stream.granule = page.granule;
      if (page.flags & 4) stream.eos = true;
    }
    pages.push([pos, page.end]);
    pos = page.end;
  }
  const notes =
    [...streams.values()].some((stream) => !stream.eos) && !problems.length
      ? ["no end-of-stream page (some encoders leave it out)"]
      : [];
  return { problems, pages, junkBytes, notes };
}

// ------------------------------------------------------------------ ffmpeg

type FfmpegRun = {
  code: number | null;
  stdout: string;
  stderr: string;
  bytes: number;
  error: string | null;
};

function runFfmpeg(args: string[], { countStdout = false } = {}) {
  return new Promise<FfmpegRun>((resolve) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (countStdout) bytes += chunk.length;
      else stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 200_000) stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, bytes, error: error.message });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        bytes,
        error: signal === "SIGKILL" ? "ffmpeg timed out" : null,
      });
    });
  });
}

let ffmpegAvailable: Promise<boolean> | null = null;
const hasFfmpeg = () =>
  (ffmpegAvailable ??= runFfmpeg(["-hide_banner", "-version"]).then(
    (run) => !run.error && run.code === 0,
  ));

const PCM_FOR_BPS: Record<number, string> = {
  8: "pcm_s8",
  16: "pcm_s16le",
  24: "pcm_s24le",
  32: "pcm_s32le",
};

async function decodedMd5(filePath: string, codec: string) {
  const run = await runFfmpeg([
    "-nostdin",
    "-v",
    "error",
    "-i",
    filePath,
    "-map",
    "0:a:0",
    "-c:a",
    codec,
    "-f",
    "md5",
    "-",
  ]);
  return { md5: /MD5=([0-9a-f]{32})/i.exec(run.stdout)?.[1]?.toLowerCase() ?? null, run };
}

/** Decodes the whole file: it must decode to its full length with at most `maxErrors` errors. */
async function checkDecode(filePath: string, maxErrors: number): Promise<AudioIntegrityResult> {
  if (!(await hasFfmpeg())) return result("skipped", "ffmpeg not found");
  const probe = await runFfmpeg(["-nostdin", "-hide_banner", "-i", filePath]);
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr);
  const expected = duration
    ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
    : 0;
  const run = await runFfmpeg(
    ["-nostdin", "-v", "error", "-i", filePath, "-map", "0:a:0"].concat([
      "-ac",
      "2",
      "-ar",
      "44100",
      "-f",
      "s16le",
      "-",
    ]),
    { countStdout: true },
  );
  if (run.error) return result("skipped", run.error);
  const errors = run.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const decoded = run.bytes / (44100 * 4);
  const example = errors[0]?.replace(/^\[[^\]]*\]\s*/, "").slice(0, 100);
  const notes = errors.length ? [`${errors.length} decoder warning(s), e.g. "${example}"`] : [];
  if (decoded < 0.5) {
    return result("damaged", `can't be decoded${example ? `: ${example}` : ""}`, notes);
  }
  if (expected > 0 && decoded < expected - Math.max(2, expected * 0.02)) {
    return result(
      "damaged",
      `only ${decoded.toFixed(1)}s of ${expected.toFixed(1)}s decodes`,
      notes,
    );
  }
  if (errors.length > maxErrors) {
    return result("damaged", `${errors.length} decoder errors (more than ${maxErrors})`, notes);
  }
  return result("ok", null, notes);
}

/** Runs `check` on a temporary copy holding only `parts` of `buf`, so junk can't add decoder errors. */
async function withCleanCopy<T>(
  buf: Buffer,
  parts: Buffer[],
  extension: string,
  check: (copy: string) => Promise<T>,
) {
  const directory = path.join(tmpdir(), "aurral-audio-check");
  await mkdir(directory, { recursive: true });
  const copy = path.join(directory, `${randomBytes(8).toString("hex")}${extension}`);
  await writeFile(copy, parts.length === 1 ? parts[0]! : Buffer.concat(parts));
  try {
    return await check(copy);
  } finally {
    await rm(copy, { force: true });
  }
}

const withNotes = (notes: string[], checked: AudioIntegrityResult) => ({
  ...checked,
  notes: [...notes, ...checked.notes],
});

// ------------------------------------------------------------------ checks

async function checkFlac(filePath: string, buf: Buffer): Promise<AudioIntegrityResult> {
  const walk = walkFlac(buf);
  const notes = junkNote(walk.junkBytes);
  if (walk.problems.length) return result("damaged", firstProblem(walk.problems), notes);
  const info = walk.info!;
  const codec = PCM_FOR_BPS[info.bps];
  if (!info.md5) {
    return result("ok", null, [...notes, "no audio checksum stored; frame checksums all fine"]);
  }
  // 12- and 20-bit audio has no matching PCM format to hash, so the frame CRCs are the check
  if (!codec)
    return result("ok", null, [...notes, `${info.bps}-bit audio: frame checksums all fine`]);
  if (!(await hasFfmpeg())) {
    return result("ok", null, [...notes, "ffmpeg not found; frame checksums all fine"]);
  }
  const compare = async (target: string) => {
    const { md5, run } = await decodedMd5(target, codec);
    if (run.error && !md5) return result("skipped", run.error, notes);
    if (md5 === info.md5) return result("ok", null, [...notes, "audio matches its checksum"]);
    return result("damaged", "decoded audio doesn't match the file's own checksum", notes);
  };
  if (!walk.junkBytes) return compare(filePath);
  const parts = [
    buf.subarray(0, info.audioStart),
    ...walk.frames.map(([s, e]) => buf.subarray(s, e)),
  ];
  return withCleanCopy(buf, parts, ".flac", compare);
}

async function checkMp3(buf: Buffer, maxErrors: number) {
  const walk = walkMp3(buf);
  if (!walk) return null;
  const notes = junkNote(walk.junkBytes);
  if (walk.problems.length) return result("damaged", firstProblem(walk.problems), notes);
  const decoded = await withCleanCopy(buf, [buf.subarray(walk.start, walk.end)], ".mp3", (copy) =>
    checkDecode(copy, maxErrors),
  );
  return withNotes(notes, decoded);
}

async function checkOgg(filePath: string, buf: Buffer, extension: string, maxErrors: number) {
  const walk = walkOgg(buf);
  if (!walk) return null;
  const notes = [...junkNote(walk.junkBytes), ...walk.notes];
  if (walk.problems.length) return result("damaged", firstProblem(walk.problems), notes);
  if (!walk.junkBytes) return withNotes(notes, await checkDecode(filePath, maxErrors));
  const parts = walk.pages.map(([s, e]) => buf.subarray(s, e));
  return withNotes(
    notes,
    await withCleanCopy(buf, parts, extension, (copy) => checkDecode(copy, maxErrors)),
  );
}

/** Checks one audio file. Never throws: a file that can't be read or decoded at all is "skipped". */
export async function checkAudioIntegrity(
  filePath: string,
  { maxErrors = DEFAULT_MAX_DECODER_ERRORS } = {},
): Promise<AudioIntegrityResult> {
  try {
    const size = (await stat(filePath)).size;
    if (size === 0) return result("damaged", "file is empty");
    const extension = path.extname(filePath).toLowerCase();
    const walkable = size <= MAX_WALK_BYTES;
    if (extension === ".flac" && walkable) {
      const buf = await readFile(filePath);
      if (!buf.subarray(0, 4 << 20).includes("fLaC")) {
        return result("damaged", "named .flac but isn't a FLAC file");
      }
      return await checkFlac(filePath, buf);
    }
    if (extension === ".mp3" && walkable) {
      const checked = await checkMp3(await readFile(filePath), maxErrors);
      if (checked) return checked;
    }
    if ([".ogg", ".oga", ".opus"].includes(extension) && walkable) {
      const checked = await checkOgg(filePath, await readFile(filePath), extension, maxErrors);
      if (checked) return checked;
    }
    return await checkDecode(filePath, maxErrors);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return result(
      "skipped",
      `can't read file: ${String(code || (error as Error)?.message || error)}`,
    );
  }
}
