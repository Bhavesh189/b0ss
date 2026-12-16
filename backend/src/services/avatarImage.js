/**
 * Avatar image pipeline (Cycle 22) — the bytes behind a B0SS avatar,
 * whether uploaded by the user or returned by an image provider.
 *
 * No image library is bundled (1 GB VM), so this module does the safety
 * work in pure JS and uses ffmpeg only as an optional enhancer:
 *
 *  1. Sniff the real format from magic bytes — the file name and the
 *     client-sent MIME type are never trusted. PNG / JPEG / WebP / GIF
 *     only; SVG is rejected outright (script-bearing XML has no place
 *     in an avatar), everything else is rejected too.
 *  2. Parse dimensions + frame count from the container headers and
 *     enforce caps BEFORE any decoder sees the bytes: byte size,
 *     min/max dimension, total pixels and pixels x frames (the
 *     decompression-bomb guard — a tiny file may not expand into a
 *     giant bitmap or a thousand-frame animation).
 *  3. Strip metadata at the container level: EXIF/GPS, XMP, ICC,
 *     PNG text chunks, JPEG APPn/COM segments, GIF comment/plaintext/
 *     application extensions, WebP EXIF/XMP/ICCP chunks. What is
 *     stored never carries where the photo was taken.
 *  4. When ffmpeg is installed (probed once, absence degrades honestly
 *     like the Cycle 20 media ladder), a static image is also
 *     decode-verified and normalised to a square 512x512 PNG master
 *     (centre/top/bottom or left/centre/right crops become the
 *     pickable options for an upload). Animated images keep their
 *     animation: the stripped original is the master and the client
 *     scales it. Without ffmpeg the stripped original is stored and
 *     labelled `metadata-stripped` — never claimed square.
 *
 * ffmpeg only ever receives fixed arguments and the image on stdin
 * (protocol whitelist: pipe), so untrusted bytes cannot become a
 * command, a path or a network fetch.
 */
import { spawn } from 'node:child_process';
import { errors } from '../lib/errors.js';
import { LIMITS } from '../config/limits.js';

export const AVATAR_IMAGE_CAPS = Object.freeze({
  maxBytes: LIMITS.avatarBytes, // 5 MB in, whatever the format claims
  minDimension: 32,
  maxDimension: 4096,
  maxPixels: 16 * 1024 * 1024, // 16 MP decoded ceiling
  maxFrames: 120,
  maxAnimatedPixels: 64 * 1024 * 1024, // pixels x frames ceiling
  masterSize: 512, // square master edge when ffmpeg normalises
  maxMasterBytes: 4 * 1024 * 1024,
});

const invalid = (message) => errors.validation(message, { field: 'avatar' });

// ---------------------------------------------------------------------------
// CRC32 (PNG chunk validation)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Format parsers: each returns { format, mime, width, height, frames,
// animated, stripped } or throws a validation error. `stripped` is the
// metadata-free byte stream, structurally identical otherwise.
// ---------------------------------------------------------------------------

function parsePng(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 8 || sig.some((b, i) => buf[i] !== b)) return null;
  const keep = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'acTL', 'fcTL', 'fdAT']);
  const parts = [buf.subarray(0, 8)];
  let off = 8;
  let width = 0;
  let height = 0;
  let frames = 1;
  let sawIdat = false;
  let sawIend = false;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || off + 12 + len > buf.length) throw invalid('That PNG is damaged');
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(buf.subarray(off + 4, off + 8 + len)) !== crc) throw invalid('That PNG is damaged');
    if (type === 'IHDR') {
      if (off !== 8 || len !== 13) throw invalid('That PNG is damaged');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'acTL' && len >= 4) {
      frames = Math.max(1, data.readUInt32BE(0));
    } else if (type === 'IDAT') sawIdat = true;
    else if (type === 'IEND') sawIend = true;
    if (keep.has(type)) parts.push(buf.subarray(off, off + 12 + len));
    off += 12 + len;
    if (type === 'IEND') break;
  }
  if (!width || !height || !sawIdat || !sawIend) throw invalid('That PNG is damaged');
  return {
    format: 'png', mime: 'image/png', width, height, frames,
    animated: frames > 1, stripped: Buffer.concat(parts),
  };
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const parts = [buf.subarray(0, 2)];
  let off = 2;
  let width = 0;
  let height = 0;
  let sawScan = false;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) throw invalid('That JPEG is damaged');
    let marker = buf[off + 1];
    while (marker === 0xff && off + 2 < buf.length) { off += 1; marker = buf[off + 1]; } // padding
    if (marker === 0xd9) { // EOI
      parts.push(buf.subarray(off, off + 2));
      off += 2;
      break;
    }
    if (marker >= 0xd0 && marker <= 0xd7) { off += 2; continue; } // restart markers live in scan data
    const len = buf.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buf.length) throw invalid('That JPEG is damaged');
    const seg = buf.subarray(off, off + 2 + len);
    const isSof = [0xc0, 0xc1, 0xc2].includes(marker);
    if (isSof) {
      if (len < 7) throw invalid('That JPEG is damaged');
      height = buf.readUInt16BE(off + 5);
      width = buf.readUInt16BE(off + 7);
    }
    // Keep JFIF APP0 + Adobe APP14 (colour transform); drop every other
    // APPn (EXIF/XMP live in APP1) and comments.
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if ((!isApp && marker !== 0xfe) || marker === 0xe0 || marker === 0xee) parts.push(seg);
    off += 2 + len;
    if (marker === 0xda) { // SOS: entropy-coded data until EOI
      sawScan = true;
      let i = off;
      while (i + 1 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const next = buf[i + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { i += 2; continue; }
        break;
      }
      if (i + 1 >= buf.length || buf[i + 1] !== 0xd9) throw invalid('That JPEG is damaged');
      parts.push(buf.subarray(off, i + 2));
      off = i + 2;
      break;
    }
  }
  if (!width || !height || !sawScan) throw invalid('That JPEG is damaged');
  return {
    format: 'jpeg', mime: 'image/jpeg', width, height, frames: 1,
    animated: false, stripped: Buffer.concat(parts),
  };
}

function gifSubBlocks(buf, off) {
  let i = off;
  for (;;) {
    if (i >= buf.length) throw invalid('That GIF is damaged');
    const size = buf[i];
    i += 1;
    if (size === 0) return i;
    i += size;
    if (i > buf.length) throw invalid('That GIF is damaged');
  }
}

function parseGif(buf) {
  const head = buf.toString('ascii', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return null;
  if (buf.length < 14) throw invalid('That GIF is damaged');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  let off = 13;
  if (packed & 0x80) off += 3 * 2 ** ((packed & 0x07) + 1);
  if (off > buf.length) throw invalid('That GIF is damaged');
  const parts = [buf.subarray(0, off)];
  let frames = 0;
  let sawTrailer = false;
  while (off < buf.length) {
    const tag = buf[off];
    if (tag === 0x3b) { parts.push(buf.subarray(off, off + 1)); sawTrailer = true; break; }
    if (tag === 0x21) { // extension: label + sub-blocks
      if (off + 2 > buf.length) throw invalid('That GIF is damaged');
      const label = buf[off + 1];
      const end = gifSubBlocks(buf, off + 2);
      // Keep only the graphic control extension (delay/disposal);
      // comment, plaintext and application blocks can carry anything.
      if (label === 0xf9) parts.push(buf.subarray(off, end));
      off = end;
      continue;
    }
    if (tag === 0x2c) { // image descriptor
      if (off + 10 > buf.length) throw invalid('That GIF is damaged');
      const iw = buf.readUInt16LE(off + 5);
      const ih = buf.readUInt16LE(off + 7);
      if (!iw || !ih || iw > width || ih > height) throw invalid('That GIF is damaged');
      let i = off + 10;
      if (buf[off + 9] & 0x80) i += 3 * 2 ** ((buf[off + 9] & 0x07) + 1);
      if (i >= buf.length) throw invalid('That GIF is damaged');
      i += 1; // LZW minimum code size
      const end = gifSubBlocks(buf, i);
      parts.push(buf.subarray(off, end));
      frames += 1;
      off = end;
      continue;
    }
    throw invalid('That GIF is damaged');
  }
  if (!width || !height || !frames || !sawTrailer) throw invalid('That GIF is damaged');
  return {
    format: 'gif', mime: 'image/gif', width, height, frames,
    animated: frames > 1, stripped: Buffer.concat(parts),
  };
}

function parseWebp(buf) {
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const drop = new Set(['EXIF', 'XMP ', 'ICCP']);
  const chunks = [];
  let off = 12;
  let width = 0;
  let height = 0;
  let frames = 1;
  let sawImage = false;
  while (off + 8 <= buf.length) {
    const type = buf.toString('ascii', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    const dataOff = off + 8;
    if (dataOff + len > buf.length) throw invalid('That WebP is damaged');
    const data = buf.subarray(dataOff, dataOff + len);
    if (type === 'VP8X') {
      if (len < 10) throw invalid('That WebP is damaged');
      width = data.readUIntLE(4, 3) + 1;
      height = data.readUIntLE(7, 3) + 1;
      const clean = Buffer.from(data);
      clean[0] &= ~(0x20 | 0x08 | 0x04); // ICC / EXIF / XMP flags off
      chunks.push({ type, data: clean });
    } else if (type === 'VP8 ') {
      if (len < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) throw invalid('That WebP is damaged');
      width = width || (data.readUInt16LE(6) & 0x3fff);
      height = height || (data.readUInt16LE(8) & 0x3fff);
      sawImage = true;
      chunks.push({ type, data });
    } else if (type === 'VP8L') {
      if (len < 5 || data[0] !== 0x2f) throw invalid('That WebP is damaged');
      const bits = data.readUInt32LE(1);
      width = width || ((bits & 0x3fff) + 1);
      height = height || (((bits >> 14) & 0x3fff) + 1);
      sawImage = true;
      chunks.push({ type, data });
    } else if (type === 'ANMF') {
      frames += 1;
      sawImage = true;
      chunks.push({ type, data });
    } else if (!drop.has(type)) {
      if (type === 'ANIM') sawImage = true;
      chunks.push({ type, data });
    }
    off = dataOff + len + (len % 2);
  }
  if (!width || !height || !sawImage) throw invalid('That WebP is damaged');
  const body = [];
  for (const { type, data } of chunks) {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32LE(data.length, 4);
    body.push(head, data);
    if (data.length % 2) body.push(Buffer.from([0]));
  }
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.reduce((n, b) => n + b.length, 0), 4);
  riff.write('WEBP', 8, 'ascii');
  return {
    format: 'webp', mime: 'image/webp', width, height,
    frames: Math.max(1, frames - (frames > 1 ? 1 : 0)),
    animated: frames > 1, stripped: Buffer.concat([riff, ...body]),
  };
}

/** SVG (and anything XML/HTML-shaped) is refused by name, not by accident. */
function looksLikeSvg(buf) {
  const head = buf.subarray(0, 512).toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg')) || head.startsWith('<!doctype svg');
}

/**
 * Sniff + parse + cap + strip one candidate avatar image.
 * Returns metadata and the stripped bytes; throws validation errors
 * with user-readable messages.
 */
export function inspectAvatarImage(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (!buf.length) throw invalid('That image is empty');
  if (buf.length > AVATAR_IMAGE_CAPS.maxBytes) {
    throw errors.fileTooLarge(`Avatar images can be at most ${Math.round(AVATAR_IMAGE_CAPS.maxBytes / 1024 / 1024)} MB`);
  }
  if (looksLikeSvg(buf)) throw invalid('SVG avatars are not supported — use a PNG, JPEG, WebP or GIF image');
  const parsed = parsePng(buf) ?? parseJpeg(buf) ?? parseGif(buf) ?? parseWebp(buf);
  if (!parsed) throw invalid('That file is not a PNG, JPEG, WebP or GIF image');
  const { width, height, frames } = parsed;
  if (width < AVATAR_IMAGE_CAPS.minDimension || height < AVATAR_IMAGE_CAPS.minDimension) {
    throw invalid(`That image is too small (at least ${AVATAR_IMAGE_CAPS.minDimension}x${AVATAR_IMAGE_CAPS.minDimension})`);
  }
  if (width > AVATAR_IMAGE_CAPS.maxDimension || height > AVATAR_IMAGE_CAPS.maxDimension) {
    throw invalid(`That image is too large (at most ${AVATAR_IMAGE_CAPS.maxDimension}px on a side)`);
  }
  if (width * height > AVATAR_IMAGE_CAPS.maxPixels) throw invalid('That image has too many pixels');
  if (frames > AVATAR_IMAGE_CAPS.maxFrames) throw invalid('That animation has too many frames');
  if (width * height * frames > AVATAR_IMAGE_CAPS.maxAnimatedPixels) {
    throw invalid('That animation is too large');
  }
  return { ...parsed, bytes: parsed.stripped.length };
}

// ---------------------------------------------------------------------------
// Optional ffmpeg normalisation to a square master
// ---------------------------------------------------------------------------

let runnerOverride = null;
let ffmpegMissing = false;

/** Tests inject a runner (args, inputBuffer) -> Buffer | null. */
export function setAvatarImageRunner(runner) {
  runnerOverride = runner;
  ffmpegMissing = false;
}

function runFfmpeg(args, input, timeoutMs = 15_000) {
  if (runnerOverride) return Promise.resolve().then(() => runnerOverride(args, input));
  if (ffmpegMissing) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      ffmpegMissing = true;
      resolve(null);
      return;
    }
    const out = [];
    let outBytes = 0;
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(null); }, timeoutMs);
    child.on('error', () => { ffmpegMissing = true; done(null); });
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > AVATAR_IMAGE_CAPS.maxMasterBytes) { child.kill('SIGKILL'); done(null); return; }
      out.push(chunk);
    });
    child.on('close', (code) => done(code === 0 && outBytes ? Buffer.concat(out) : null));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * One square crop of a static image as a 512 PNG, or null when ffmpeg
 * is unavailable / cannot decode it. `anchor` 0 | 0.5 | 1 slides the
 * crop along the long axis (top/centre/bottom or left/centre/right).
 */
export async function squareCropPng(stripped, { width, height }, anchor = 0.5) {
  const side = Math.min(width, height);
  const x = Math.round((width - side) * anchor);
  const y = Math.round((height - side) * anchor);
  const size = AVATAR_IMAGE_CAPS.masterSize;
  const out = await runFfmpeg([
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'pipe',
    '-i', 'pipe:0', '-frames:v', '1',
    '-vf', `crop=${side}:${side}:${x}:${y},scale=${size}:${size}:flags=lanczos`,
    '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
  ], stripped);
  if (!out) return null;
  try {
    const check = inspectAvatarImage(out);
    if (check.format !== 'png' || check.width !== size || check.height !== size) return null;
    return check.stripped;
  } catch {
    return null;
  }
}

/**
 * Full pipeline for one candidate image. Returns the pickable variants:
 *  - animated: one variant, the stripped original (animation kept);
 *  - static + ffmpeg: up to 3 square crops (1 when already square);
 *  - static, no ffmpeg: one variant, the stripped original, honestly
 *    labelled — the client crops with CSS, nothing is claimed square.
 * Each variant: { buffer, format, mime, width, height, processed }.
 */
export async function processAvatarImage(buffer, { variants = true } = {}) {
  const info = inspectAvatarImage(buffer);
  const base = {
    format: info.format, mime: info.mime, width: info.width, height: info.height,
    frames: info.frames, animated: info.animated,
  };
  if (info.animated) {
    return {
      ...base,
      variants: [{ buffer: info.stripped, format: info.format, mime: info.mime, width: info.width, height: info.height, processed: 'animated-stripped' }],
    };
  }
  const anchors = variants && info.width !== info.height ? [0.5, 0, 1] : [0.5];
  const crops = [];
  for (const anchor of anchors) {
    const png = await squareCropPng(info.stripped, info, anchor);
    if (!png) break;
    crops.push({
      buffer: png, format: 'png', mime: 'image/png',
      width: AVATAR_IMAGE_CAPS.masterSize, height: AVATAR_IMAGE_CAPS.masterSize,
      processed: 'square-512', anchor,
    });
  }
  if (crops.length) return { ...base, variants: crops };
  return {
    ...base,
    variants: [{ buffer: info.stripped, format: info.format, mime: info.mime, width: info.width, height: info.height, processed: 'metadata-stripped' }],
  };
}
