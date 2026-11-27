// png-squeeze-01: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// One run answers a whole set of 8 instances: it reads /input/<id>/image.png
// (a stored PNG, colour type 6, every row unfiltered) and writes
// /output/<id>/image.png, losslessly, as small as it can. Outside a container
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and /output.
//
// Method: for each image, try every exact form it can take (a palette when it
// holds at most 256 colours, grey / grey+alpha when every pixel is grey, RGB /
// RGBA otherwise, a tRNS key when one fully transparent value can stand for
// the alpha channel) and every filter choice (each row unfiltered, one fixed
// filter, or each row its own by the minimum-sum heuristic, the
// fewest-distinct-pairs heuristic, or brute force: each of the five filters
// compressed by zlib after the 32 KiB written before it, the smallest kept).
// Each candidate is weighed by zlib at level 6; the winner is then written
// with the smallest of several zlib settings (level 9 / level 6, memLevel 8 /
// 9, default / filtered strategy). Everything is deterministic: no clock, no
// randomness, no environment input, so two runs write byte-identical files.

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunkOf(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkOf(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG's filter 4. */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Unfilter one row: `raw` holds the filtered bytes, `prev` the row above. */
function unfilterRow(type: number, raw: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = raw.length;
  if (type === 0) {
    out.set(raw);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (raw[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (raw[i] + (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = (raw[i] + ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (raw[i] + paeth(a, b, c)) & 0xff;
    }
  }
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decode any PNG the contest reads (colour types 0, 2, 3, 4, 6, bit depth 8,
 * non-interlaced) into RGBA bytes. Throws when the file is not one.
 */
function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut-short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC fails`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
      if (!Object.hasOwn(CHANNELS, colourType)) throw new Error(`colour type ${colourType} unread`);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected ${type} chunk`);
    }
  }
  if (width === 0 || height === 0 || !ended) throw new Error('no image');
  if (colourType === 3 && palette === null) throw new Error('palette image without PLTE');
  const z = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    z.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(z);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(raw[y * (stride + 1)], row, prev, bpp, out);
    prev = out;
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0; i < n; i++, s += 3) {
      rgba[i * 4] = samples[s];
      rgba[i * 4 + 1] = samples[s + 1];
      rgba[i * 4 + 2] = samples[s + 2];
      rgba[i * 4 + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0; i < n; i++) {
      const g = samples[i];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0; i < n; i++, s += 2) {
      const g = samples[s];
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = samples[s + 1];
    }
  } else {
    const plte = palette as Uint8Array;
    for (let i = 0; i < n; i++) {
      const idx = samples[i];
      rgba[i * 4] = plte[idx * 3];
      rgba[i * 4 + 1] = plte[idx * 3 + 1];
      rgba[i * 4 + 2] = plte[idx * 3 + 2];
      rgba[i * 4 + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  if (trns !== null && (colourType === 0 || colourType === 2)) {
    if (colourType === 0) {
      const key = (trns[0] << 8) | trns[1];
      for (let i = 0; i < n; i++) if (rgba[i * 4] === key) rgba[i * 4 + 3] = 0;
    } else {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let i = 0; i < n; i++) {
        if (rgba[i * 4] === kr && rgba[i * 4 + 1] === kg && rgba[i * 4 + 2] === kb) rgba[i * 4 + 3] = 0;
      }
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------- image analysis

type Colour = { r: number; g: number; b: number; a: number; word: number; count: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.entries()].map(([word, count]) => ({
    r: (word >>> 24) & 0xff,
    g: (word >>> 16) & 0xff,
    b: (word >>> 8) & 0xff,
    a: word & 0xff,
    word,
    count,
  }));
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ------------------------------------------------------------------- palettes

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word) as number;
  }
  return { plte, trns, indices };
}

// -------------------------------------------------------------------- filters

/** Row `cur` (stride samples, bpp a pixel, `prev` the row above) filtered by `type`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
// Brute-force trials are scored by zlib at this level. Level 6 tracks the
// final level-9 stream more closely on channel data (+~50-1,200 bytes an
// image), but it picks worse rows on palette data (i005 lost ~21 points on
// the practice set), so palette forms stay at level 4.
const BRUTE_LEVEL_CHANNELS = 6;
const BRUTE_LEVEL_PALETTE = 4;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for
 * every row, or 'minsum', 'pairs' or 'brute' (each row its own, the lower
 * type on a tie).
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, palette: boolean = false): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const level = palette ? BRUTE_LEVEL_PALETTE : BRUTE_LEVEL_CHANNELS;
        cost = deflateSync(trial[t], before.length === 0 ? { level, memLevel: 9 } : { level, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------- forms

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
};

const PALETTE_FILTERS: FilterChoice[] = [0, 1, 2, 3, 4, 'minsum', 'brute'];
const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

/** The forms the image can be written in exactly, each with its filters. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: PALETTE_FILTERS });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN = { level: 6, memLevel: 8 };
const FINAL_SETTINGS = [
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 8 },
  { level: 6, memLevel: 9 },
];

/**
 * The smallest PNG of the image: screen every form and filter at level 6,
 * then write the winner with the smallest of several zlib settings.
 */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, form.colourType === 3);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const winner = best as { form: Form; data: Uint8Array; bytes: number };
  let idat: Uint8Array | null = null;
  for (const settings of FINAL_SETTINGS) {
    const z = deflateSync(winner.data, settings);
    if (idat === null || z.length < idat.length) idat = new Uint8Array(z.buffer, z.byteOffset, z.length);
  }
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', idat as Uint8Array]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------------ main

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = squeeze(rgba, width, height);
  if (png.length > 4194304) throw new Error(`${id}: squeezed PNG is ${png.length} bytes, over 4 MiB`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
  // Verify what was written before moving on: it must decode back to the
  // same pixels, so a broken write fails loudly here instead of scoring 0.
  const check = decodePng(new Uint8Array(readFileSync(join(OUTPUT_DIR, id, 'image.png'))));
  if (check.width !== width || check.height !== height || check.rgba.length !== rgba.length) {
    throw new Error(`${id}: written PNG does not decode to the same size`);
  }
  for (let i = 0; i < rgba.length; i++) {
    if (check.rgba[i] !== rgba[i]) throw new Error(`${id}: written PNG differs at byte ${i}`);
  }
}
