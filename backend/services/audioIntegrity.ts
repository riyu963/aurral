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
import PQueue from "p-queue";
import type { AudioIntegrity } from "./trackMatching/audioIntegrity.ts";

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

// A read past the end is 0, which no check accepts as valid audio.
const byteAt = (bytes: ArrayLike<number>, index: number) => bytes[index] ?? 0;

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
  for (let i = start; i < end; i++) c = byteAt(CRC8, c ^ byteAt(buf, i));
  return c;
}

function crc16(buf: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++)
    crc = ((crc << 8) ^ byteAt(CRC16, ((crc >> 8) ^ byteAt(buf, i)) & 0xff)) & 0xffff;
  return crc;
}

/** Ogg page CRC-32 (not reflected, zero start), computed as if the stored CRC field were zero. */
function oggCrc(buf: Buffer, start: number, end: number) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = i >= start + 22 && i < start + 26 ? 0 : byteAt(buf, i);
    crc = ((crc << 8) ^ byteAt(CRC32, ((crc >>> 24) ^ byte) & 0xff)) >>> 0;
  }
  return crc;
}

const formatTime = (samples: number, rate: number) => {
  const seconds = Math.max(0, samples / (rate || 44100));
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
};

const firstProblem = (problems: string[]) =>
  (problems[0] ?? "") + (problems.length > 1 ? ` (+${problems.length - 1} more)` : "");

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
    const last = byteAt(buf, p) & 0x80;
    const type = byteAt(buf, p) & 0x7f;
    const length = buf.readUIntBE(p + 1, 3);
    if (type === 0 && length >= 34 && p + 4 + 34 <= buf.length) {
      const s = p + 4;
      const md5 = buf.subarray(s + 18, s + 34).toString("hex");
      info = {
        maxBlock: buf.readUInt16BE(s + 2),
        sampleRate:
          (byteAt(buf, s + 10) << 12) | (byteAt(buf, s + 11) << 4) | (byteAt(buf, s + 12) >> 4),
        channels: ((byteAt(buf, s + 12) >> 1) & 7) + 1,
        bps: (((byteAt(buf, s + 12) & 1) << 4) | (byteAt(buf, s + 13) >> 4)) + 1,
        totalSamples: (byteAt(buf, s + 13) & 15) * 2 ** 32 + buf.readUInt32BE(s + 14),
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

type FrameCodes = {
  variable: number;
  bsCode: number;
  srCode: number;
  chCode: number;
  ssCode: number;
};

function frameCodes(buf: Buffer, p: number): FrameCodes | null {
  if (p + 4 >= buf.length || buf[p] !== 0xff || (byteAt(buf, p + 1) & 0xfe) !== 0xf8) return null;
  const codes = {
    variable: byteAt(buf, p + 1) & 1,
    bsCode: byteAt(buf, p + 2) >> 4,
    srCode: byteAt(buf, p + 2) & 15,
    chCode: byteAt(buf, p + 3) >> 4,
    ssCode: (byteAt(buf, p + 3) >> 1) & 7,
  };
  const reserved =
    codes.bsCode === 0 ||
    codes.srCode === 15 ||
    codes.chCode > 10 ||
    codes.ssCode === 3 ||
    (byteAt(buf, p + 3) & 1) !== 0;
  return reserved ? null : codes;
}

const read16 = (buf: Buffer, q: number) => (byteAt(buf, q) << 8) | byteAt(buf, q + 1);

/** The block size a frame header's code gives, and where the header continues. */
function frameBlocksize(buf: Buffer, q: number, bsCode: number) {
  if (bsCode === 1) return { value: 192, q };
  if (bsCode <= 5) return { value: 576 << (bsCode - 2), q };
  if (bsCode === 6) return { value: byteAt(buf, q) + 1, q: q + 1 };
  if (bsCode === 7) return { value: read16(buf, q) + 1, q: q + 2 };
  return { value: 256 << (bsCode - 8), q };
}

/** The sample rate a frame header's code gives, and where the header continues. */
function frameRate(buf: Buffer, q: number, srCode: number) {
  if (srCode === 12) return { value: byteAt(buf, q) * 1000, q: q + 1 };
  if (srCode === 13) return { value: read16(buf, q), q: q + 2 };
  if (srCode === 14) return { value: read16(buf, q) * 10, q: q + 2 };
  return { value: FLAC_SAMPLE_RATES[srCode] ?? 0, q };
}

function agreesWithStreamInfo(codes: FrameCodes, rate: number, info: StreamInfo) {
  const { srCode, chCode, ssCode } = codes;
  if (srCode !== 0 && rate !== info.sampleRate) return false;
  if ((chCode <= 7 ? chCode + 1 : 2) !== info.channels) return false;
  return ssCode === 0 || FLAC_SAMPLE_SIZES[ssCode] === info.bps;
}

/** A frame header at p that is valid and consistent with STREAMINFO, or null. */
function frameHeader(buf: Buffer, p: number, info: StreamInfo): FrameHeader | null {
  const codes = frameCodes(buf, p);
  if (!codes) return null;
  const number = readUtf8Number(buf, p + 4);
  if (!number) return null;
  const numberEnd = p + 4 + number.length;
  if (numberEnd + 3 >= buf.length) return null;
  const blocksize = frameBlocksize(buf, numberEnd, codes.bsCode);
  const rate = frameRate(buf, blocksize.q, codes.srCode);
  const q = rate.q;
  if (q >= buf.length || !agreesWithStreamInfo(codes, rate.value, info)) return null;
  if (crc8(buf, p, q) !== buf[q]) return null;
  return {
    start: p,
    headerEnd: q + 1,
    sample: codes.variable ? number.value : number.value * info.maxBlock,
    blocksize: blocksize.value,
    chCode: codes.chCode,
    bps: codes.ssCode === 0 ? info.bps : byteAt(FLAC_SAMPLE_SIZES, codes.ssCode),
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

type BitReader = ReturnType<typeof bitReader>;

function bitReader(buf: Buffer, startByte: number) {
  const limit = buf.length * 8;
  let bit = startByte * 8;
  return {
    position: () => bit,
    skip(count: number) {
      bit += count;
      if (bit > limit) throw END_OF_FILE;
    },
    read(count: number) {
      if (bit + count > limit) throw END_OF_FILE;
      let value = 0;
      for (let done = 0; done < count;) {
        const offset = bit & 7;
        const take = Math.min(8 - offset, count - done);
        value =
          value * (1 << take) +
          ((byteAt(buf, bit >>> 3) >> (8 - offset - take)) & ((1 << take) - 1));
        bit += take;
        done += take;
      }
      return value;
    },
    unary() {
      let zeros = 0;
      for (;;) {
        if (bit >= limit) throw END_OF_FILE;
        const offset = bit & 7;
        const rest = (byteAt(buf, bit >>> 3) << offset) & 0xff;
        if (rest !== 0) {
          const leading = Math.clz32(rest) - 24;
          bit += leading + 1;
          return zeros + leading;
        }
        zeros += 8 - offset;
        bit += 8 - offset;
      }
    },
  };
}

/** Skips a Rice-coded residual; false when its partitions can't fit the block. */
function skipResidual(bits: BitReader, blocksize: number, order: number) {
  const method = bits.read(2);
  if (method > 1) return false;
  const parameterBits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  const partitionOrder = bits.read(4);
  const perPartition = blocksize >> partitionOrder;
  if (perPartition << partitionOrder !== blocksize || perPartition < order) return false;
  for (let i = 0; i < 1 << partitionOrder; i++) {
    const samples = i === 0 ? perPartition - order : perPartition;
    const parameter = bits.read(parameterBits);
    if (parameter === escape) {
      bits.skip(samples * bits.read(5));
      continue;
    }
    for (let j = 0; j < samples; j++) {
      bits.unary();
      bits.skip(parameter);
    }
  }
  return true;
}

/** Skips one subframe's body by its type; false when the type or its fields aren't valid. */
function skipSubframeBody(bits: BitReader, type: number, bps: number, blocksize: number) {
  if (type === 0) {
    bits.skip(bps);
    return true;
  }
  if (type === 1) {
    bits.skip(blocksize * bps);
    return true;
  }
  if (type >= 8 && type <= 12) {
    bits.skip((type - 8) * bps);
    return skipResidual(bits, blocksize, type - 8);
  }
  if (type < 32) return false;
  const order = (type & 31) + 1;
  bits.skip(order * bps);
  const precision = bits.read(4);
  if (precision === 15) return false;
  bits.skip(5 + order * (precision + 1));
  return skipResidual(bits, blocksize, order);
}

// The side channel of a stereo pair carries one extra bit.
const isSideChannel = (chCode: number, channel: number) =>
  (chCode === 8 && channel === 1) ||
  (chCode === 9 && channel === 0) ||
  (chCode === 10 && channel === 1);

function skipSubframe(bits: BitReader, header: FrameHeader, channel: number) {
  let bps = header.bps + (isSideChannel(header.chCode, channel) ? 1 : 0);
  if (bits.read(1) !== 0) return false; // zero padding bit
  const type = bits.read(6);
  if (bits.read(1)) bps -= bits.unary() + 1; // wasted bits per sample
  return bps > 0 && skipSubframeBody(bits, type, bps, header.blocksize);
}

/**
 * Where the frame that starts at `header` ends (after its CRC-16), found by reading its subframes
 * bit by bit: subframe headers, warm-up samples, LPC coefficients and Rice-coded residuals. Nothing
 * is decoded into audio; it only measures. Returns the end offset, -1 when the file stops inside
 * the frame, or null when the bits don't make a valid frame.
 */
function frameEnd(buf: Buffer, header: FrameHeader) {
  const bits = bitReader(buf, header.headerEnd);
  const channels = header.chCode <= 7 ? header.chCode + 1 : 2;
  try {
    for (let channel = 0; channel < channels; channel++) {
      if (!skipSubframe(bits, header, channel)) return null;
    }
  } catch (error) {
    if (error === END_OF_FILE) return -1;
    throw error;
  }
  const end = Math.ceil(bits.position() / 8) + 2; // pad to a byte, then the CRC-16
  return end > buf.length ? -1 : end;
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

function mp3Header(buf: Buffer, p: number) {
  if (p + 4 > buf.length || buf[p] !== 0xff || (byteAt(buf, p + 1) & 0xe0) !== 0xe0) return null;
  const header = {
    version: (byteAt(buf, p + 1) >> 3) & 3, // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    layer: 4 - ((byteAt(buf, p + 1) >> 1) & 3),
    brIdx: byteAt(buf, p + 2) >> 4,
    srIdx: (byteAt(buf, p + 2) >> 2) & 3,
    padding: (byteAt(buf, p + 2) >> 1) & 1,
  };
  const { version, layer, brIdx, srIdx } = header;
  if (version === 1 || layer === 4 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  return header;
}

const sameStream = (lock: Mp3Lock, header: Mp3Lock) =>
  lock.version === header.version && lock.layer === header.layer && lock.srIdx === header.srIdx;

function mp3BitrateTable(version: number, layer: number) {
  if (version === 3) return `1-${layer}`;
  return layer === 1 ? "2-1" : "2-2";
}

// MPEG-2 and 2.5 Layer III frames hold half as many samples as MPEG-1's.
const isHalfLayer3 = (version: number, layer: number) => layer === 3 && version !== 3;

function mp3Samples(version: number, layer: number) {
  if (layer === 1) return 384;
  return isHalfLayer3(version, layer) ? 576 : 1152;
}

function mp3Frame(buf: Buffer, p: number, lock?: Mp3Lock): Mp3Frame | null {
  const header = mp3Header(buf, p);
  if (!header || (lock && !sameStream(lock, header))) return null;
  const { version, layer, brIdx, srIdx, padding } = header;
  const kbps = MP3_BITRATES[mp3BitrateTable(version, layer)]?.[brIdx] ?? 0;
  const rate = MP3_RATES[version]?.[srIdx] ?? 0;
  const slotBytes = isHalfLayer3(version, layer) ? 72 : 144;
  const length =
    layer === 1
      ? (Math.floor((12 * kbps * 1000) / rate) + padding) * 4
      : Math.floor((slotBytes * kbps * 1000) / rate) + padding;
  return { length, rate, samples: mp3Samples(version, layer), version, layer, srIdx };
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

/** Where the audio starts after a leading ID3v2 tag. */
function afterId3(buf: Buffer) {
  if (buf.length <= 10 || buf.subarray(0, 3).toString("latin1") !== "ID3") return 0;
  return (
    10 +
    (((byteAt(buf, 6) & 0x7f) << 21) |
      ((byteAt(buf, 7) & 0x7f) << 14) |
      ((byteAt(buf, 8) & 0x7f) << 7) |
      (byteAt(buf, 9) & 0x7f))
  );
}

/** The frame count a Xing/Info header in the first frame states, or null. */
function xingFrameCount(buf: Buffer, first: { at: number; frame: Mp3Frame }) {
  const head = buf
    .subarray(first.at, first.at + Math.min(first.frame.length, 200))
    .toString("latin1");
  const xing = Math.max(head.indexOf("Xing"), head.indexOf("Info"));
  if (xing < 0 || first.at + xing + 12 > buf.length) return null;
  return byteAt(buf, first.at + xing + 7) & 1 ? buf.readUInt32BE(first.at + xing + 8) : null;
}

const isTrailingTag = (buf: Buffer, p: number) =>
  /^(TAG|ID3|APETAGEX|LYRICS)/.test(buf.subarray(p, p + 8).toString("latin1"));

/** Follows the frames from the first one; garbage between frames and a cut-off last frame are damage. */
function followMp3Frames(buf: Buffer, first: { at: number; frame: Mp3Frame }, problems: string[]) {
  const lock = first.frame;
  const rate = first.frame.rate;
  let p = first.at;
  let frames = 0;
  let samples = 0;
  let end = p;
  while (p < buf.length) {
    const frame = mp3Frame(buf, p, lock);
    if (frame && p + frame.length > buf.length) {
      problems.push(`last frame cut off at ${formatTime(samples, rate)}`);
      return { frames, samples, end: buf.length };
    }
    if (frame) {
      frames++;
      samples += frame.samples;
      p += frame.length;
      end = p;
      continue;
    }
    const next = mp3Chain(buf, p + 1, lock);
    if (!next) break; // only junk or tags after the last frame
    if (!isTrailingTag(buf, p)) {
      problems.push(
        `${next.at - p} bytes of garbage inside the audio at ${formatTime(samples, rate)}`,
      );
    }
    p = next.at;
  }
  return { frames, samples, end };
}

/**
 * Walks MP3 frames. Junk before the first and after the last frame is ignored; garbage between
 * frames and frames missing against the Xing/Info count are damage. Null when no MP3 stream is found.
 */
export function walkMp3(buf: Buffer) {
  const first = mp3Chain(buf, afterId3(buf));
  if (!first) return null;
  const rate = first.frame.rate;
  const problems: string[] = [];
  const xingFrames = xingFrameCount(buf, first);
  const { frames, samples, end } = followMp3Frames(buf, first, problems);
  if (xingFrames !== null) {
    const audioFrames = frames - 1; // the Info frame holds no audio
    if (audioFrames < xingFrames - 2 && xingFrames <= frames * 4) {
      const total = formatTime((samples / frames) * xingFrames, rate);
      problems.push(
        `audio missing: ${audioFrames} of ${xingFrames} frames (${formatTime(samples, rate)} of ${total})`,
      );
    }
  }
  return { problems, start: first.at, end, junkBytes: first.at + (buf.length - end) };
}

// ------------------------------------------------------------------ Ogg

type OggStream = { seq: number; granule: number; eos: boolean; rate: number };

function oggPage(buf: Buffer, p: number) {
  if (p + 27 > buf.length) return "partial" as const;
  if (buf[p + 4] !== 0) return null; // only stream structure version 0 exists
  const segments = byteAt(buf, p + 26);
  if (p + 27 + segments > buf.length) return "partial" as const;
  let body = 0;
  for (let i = 0; i < segments; i++) body += byteAt(buf, p + 27 + i);
  const end = p + 27 + segments + body;
  if (end > buf.length) return "partial" as const;
  return {
    flags: byteAt(buf, p + 5),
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
    return (byteAt(head, 27) << 12) | (byteAt(head, 28) << 4) | (byteAt(head, 29) >> 4);
  }
  return 0;
}

const OGG_MARKER = Buffer.from("OggS");

type OggPage = Exclude<ReturnType<typeof oggPage>, "partial" | null>;

const oggWhere = (stream: OggStream | undefined) =>
  stream?.rate && stream.granule > 0 ? ` at ${formatTime(stream.granule, stream.rate)}` : "";

/** Records a good page against its stream: a new stream starts, a known one must run on in order. */
function followOggPage(
  buf: Buffer,
  page: OggPage,
  streams: Map<number, OggStream>,
  problems: string[],
) {
  const stream = streams.get(page.serial);
  if (!stream) {
    const head = buf.subarray(page.bodyStart, Math.min(page.end, page.bodyStart + 40));
    streams.set(page.serial, {
      seq: page.seq,
      granule: page.granule,
      eos: Boolean(page.flags & 4),
      rate: oggStreamRate(head),
    });
    return;
  }
  if (page.seq > stream.seq + 1) {
    problems.push(`${page.seq - stream.seq - 1} page(s) missing${oggWhere(stream)}`);
  } else if (page.seq <= stream.seq) problems.push(`pages out of order${oggWhere(stream)}`);
  stream.seq = page.seq;
  if (page.granule > 0) stream.granule = page.granule;
  if (page.flags & 4) stream.eos = true;
}

/**
 * A page whose CRC fails is damage only when it belongs to a stream being read, in the expected
 * place. Anywhere else, "OggS" is just bytes inside junk.
 */
function isDamagedPage(page: OggPage, stream: OggStream | undefined): stream is OggStream {
  return Boolean(stream && page.seq > stream.seq && page.seq <= stream.seq + 4);
}

/**
 * Walks every Ogg page: each page's CRC-32 must match, sequence numbers must run on without gaps,
 * and the file must not stop partway through a page. Bytes that aren't pages are skipped. Null
 * when the file holds no Ogg page.
 */
export function walkOgg(buf: Buffer) {
  let pos = buf.indexOf(OGG_MARKER);
  if (pos < 0) return null;
  const problems: string[] = [];
  const pages: [number, number][] = [];
  const streams = new Map<number, OggStream>();
  let junkBytes = pos;
  while (pos < buf.length) {
    const next = buf.indexOf(OGG_MARKER, pos);
    if (next < 0) {
      junkBytes += buf.length - pos;
      break;
    }
    junkBytes += next - pos;
    pos = next;
    const page = oggPage(buf, pos);
    if (page === "partial") {
      problems.push(
        `file ends partway through a page${oggWhere([...streams.values()].at(-1))} (cut off)`,
      );
      break;
    }
    const stream = page ? streams.get(page.serial) : undefined;
    if (page?.crcOk) {
      followOggPage(buf, page, streams, problems);
      pages.push([pos, page.end]);
      pos = page.end;
    } else if (page && isDamagedPage(page, stream)) {
      problems.push(`damaged page${oggWhere(stream)}`);
      stream.seq = page.seq;
      pos = page.end;
    } else {
      pos++;
      junkBytes++;
    }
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
  await writeFile(copy, Buffer.concat(parts));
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
  const { info } = walk;
  if (walk.problems.length || !info) {
    return result("damaged", firstProblem(walk.problems), notes);
  }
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

const WALKED_EXTENSIONS = new Set([".flac", ".mp3", ".ogg", ".oga", ".opus"]);

/** The format's own structural check, or null when the file isn't that format after all. */
async function checkWalked(filePath: string, extension: string) {
  const buf = await readFile(filePath);
  if (extension === ".flac") {
    if (!buf.subarray(0, 4 << 20).includes("fLaC")) {
      return result("damaged", "named .flac but isn't a FLAC file");
    }
    return checkFlac(filePath, buf);
  }
  if (extension === ".mp3") return checkMp3(buf, DEFAULT_MAX_DECODER_ERRORS);
  return checkOgg(filePath, buf, extension, DEFAULT_MAX_DECODER_ERRORS);
}

const readFailure = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  return "code" in error && typeof error.code === "string" ? error.code : error.message;
};

/** Checks one audio file. Never throws: a file that can't be read or decoded at all is "skipped". */
export async function checkAudioIntegrity(filePath: string): Promise<AudioIntegrityResult> {
  try {
    const { size } = await stat(filePath);
    if (size === 0) return result("damaged", "file is empty");
    const extension = path.extname(filePath).toLowerCase();
    const walked =
      WALKED_EXTENSIONS.has(extension) && size <= MAX_WALK_BYTES
        ? await checkWalked(filePath, extension)
        : null;
    return walked ?? (await checkDecode(filePath, DEFAULT_MAX_DECODER_ERRORS));
  } catch (error) {
    return result("skipped", `can't read file: ${readFailure(error)}`);
  }
}

// A file is held in memory while it's checked, and albums validate several files at once.
const checks = new PQueue({ concurrency: 2 });

// An album grab validates every file in the release once per track it holds, so a check is kept,
// from the moment it starts, against the file's size and modification time.
const DOWNLOAD_CACHE_LIMIT = 512;
const checkedDownloads = new Map<string, Promise<AudioIntegrity>>();

function downloadVerdict(checked: AudioIntegrityResult): AudioIntegrity {
  if (checked.status === "ok") return { status: "clean" };
  if (checked.status === "damaged") {
    return { status: "corrupt", reason: checked.reason ?? "damaged audio" };
  }
  return { status: "unchecked", reason: checked.reason ?? "could not be checked" };
}

/** The one audio check a download gets, in the shape the post-download validator reads. */
export async function checkDownloadedAudio(filePath: string): Promise<AudioIntegrity> {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return { status: "unchecked", reason: "file is not on disk" };
  const key = `${filePath}\u0000${info.size}\u0000${info.mtimeMs}`;
  const cached = checkedDownloads.get(key);
  if (cached) return cached;
  const verdict = checks.add(async () => downloadVerdict(await checkAudioIntegrity(filePath)));
  if (checkedDownloads.size >= DOWNLOAD_CACHE_LIMIT) {
    const oldest = checkedDownloads.keys().next().value;
    if (oldest !== undefined) checkedDownloads.delete(oldest);
  }
  checkedDownloads.set(key, verdict);
  return verdict;
}
