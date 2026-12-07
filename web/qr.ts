// SPDX-License-Identifier: AGPL-3.0-only
//
// A QR code for an invitation link, so that a phone can open it from the owner's screen with its camera. Written here
// because there are no dependencies: only what a link needs, byte mode, error correction level M, versions 1 to 10 (up to
// 213 bytes). The steps are the ones of ISO/IEC 18004: the bits of the text, Reed-Solomon error correction over GF(256),
// the blocks interleaved, the fixed patterns, the data laid in two-column zigzags, the mask with the lowest penalty, and
// the format (and from version 7 the version) information.
//
//   const qr = encodeQr('https://gtp.example.synology.me/#invite=...');
//   qr.size, qr.modules[row][col] (true = dark), qr.version, qr.mask
//   qrPath(qr)  an SVG path of the dark modules (one unit per module, the quiet zone of 4 included)

export interface Qr {
  version: number;
  /** 0 to 7: which of the eight masks was applied. */
  mask: number;
  /** Modules per side: 17 + 4 × version. */
  size: number;
  /** modules[row][col]: true is dark. */
  modules: boolean[][];
}

/** Level M, per version: error correction codewords per block, then blocks and data codewords per block for both groups. */
const BLOCKS_M: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 0], // there is no version 0
  [10, 1, 16, 0, 0],
  [16, 1, 28, 0, 0],
  [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
];
/** Where the alignment patterns are centred, per version (rows and columns alike). */
const ALIGN: ReadonlyArray<readonly number[]> = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
export const MAX_VERSION = 10;
/** The two bits that name level M in the format information. */
const LEVEL_M = 0b00;

/** Data codewords of a version at level M. */
export const dataCodewords = (version: number): number => {
  const [, b1, d1, b2, d2] = BLOCKS_M[version]!;
  return b1 * d1 + b2 * d2;
};

/** How many bytes a version holds in byte mode at level M (the mode, the count and the bytes must fit). */
export const byteCapacity = (version: number): number => Math.floor((dataCodewords(version) * 8 - 4 - (version < 10 ? 8 : 16)) / 8);

// ---------------------------------------------------------------- Reed-Solomon over GF(256), polynomial x^8+x^4+x^3+x^2+1

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}
const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

/** The generator polynomial of degree n, highest power first without its leading 1: (x - α^0)(x - α^1)…(x - α^(n-1)). */
function generator(n: number): Uint8Array {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] = next[j]! ^ g[j]!;
      next[j + 1] = next[j + 1]! ^ mul(g[j]!, EXP[i]!);
    }
    g = next;
  }
  return Uint8Array.from(g.slice(1));
}

/** The n error correction codewords of a block: the remainder of data × x^n divided by the generator. */
export function reedSolomon(data: ArrayLike<number>, n: number): Uint8Array {
  const g = generator(n);
  const rem = new Uint8Array(n);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[n - 1] = 0;
    for (let j = 0; j < n; j++) rem[j] = rem[j]! ^ mul(g[j]!, factor);
  }
  return rem;
}

// ---------------------------------------------------------------- the codewords

/** The data codewords for these bytes in byte mode: mode, count, bytes, terminator, padding. */
export function dataBits(bytes: Uint8Array, version: number): Uint8Array {
  const capacity = dataCodewords(version);
  const bits: number[] = [];
  const put = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = new Uint8Array(capacity);
  for (let i = 0; i < bits.length; i += 8) out[i / 8] = bits.slice(i, i + 8).reduce((v, b) => (v << 1) | b, 0);
  for (let i = bits.length / 8, pad = 0; i < capacity; i++, pad++) out[i] = pad % 2 === 0 ? 0xec : 0x11;
  return out;
}

/** The data split into blocks, each with its error correction, interleaved into the order they are laid out in. */
export function interleave(data: Uint8Array, version: number): Uint8Array {
  const [ec, b1, d1, b2, d2] = BLOCKS_M[version]!;
  const blocks: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; i < b1 + b2; i++) {
    const length = i < b1 ? d1 : d2;
    blocks.push(data.subarray(at, at + length));
    at += length;
  }
  const ecs = blocks.map((b) => reedSolomon(b, ec));
  const out: number[] = [];
  for (let i = 0; i < Math.max(d1, d2); i++) for (const b of blocks) if (i < b.length) out.push(b[i]!);
  for (let i = 0; i < ec; i++) for (const e of ecs) out.push(e[i]!);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------- format and version information

/** The 15 format bits for level M and a mask: 5 data bits, 10 BCH bits, XOR 101010000010010. */
export function formatBits(mask: number): number {
  const data = (LEVEL_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}

/** The 18 version bits (versions 7 and up): 6 data bits and 12 BCH bits. */
export function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | (rem & 0xfff);
}

// ---------------------------------------------------------------- the matrix

class Matrix {
  readonly size: number;
  readonly dark: boolean[][];
  readonly fixed: boolean[][];
  constructor(size: number) {
    this.size = size;
    this.dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  set(row: number, col: number, dark: boolean): void {
    this.dark[row]![col] = dark;
    this.fixed[row]![col] = true;
  }
}

function drawFunctionPatterns(m: Matrix, version: number): void {
  const n = m.size;
  // Timing lines first: the finders and alignment patterns drawn after them cover where they cross.
  for (let i = 0; i < n; i++) {
    m.set(6, i, i % 2 === 0);
    m.set(i, 6, i % 2 === 0);
  }
  // Three finders, each with its light separator.
  for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= n || c >= n) continue;
        const ring = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        m.set(r, c, ring !== 2 && ring !== 4);
      }
    }
  }
  // Alignment patterns, except where a finder is.
  const centres = ALIGN[version]!;
  for (const r of centres) {
    for (const c of centres) {
      if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) m.set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  drawFormat(m, 0); // reserves the places; drawn again with the chosen mask
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      m.set(b, a, dark); // above the top right finder
      m.set(a, b, dark); // left of the bottom left finder
    }
  }
}

/** The format bits in both of their places, bit 0 first, and the module that is always dark. */
function drawFormat(m: Matrix, mask: number): void {
  const n = m.size;
  const bits = formatBits(mask);
  const bit = (i: number): boolean => ((bits >>> i) & 1) === 1;
  // Around the top left finder: down column 8, then left along row 8.
  for (let i = 0; i <= 5; i++) m.set(i, 8, bit(i));
  m.set(7, 8, bit(6));
  m.set(8, 8, bit(7));
  m.set(8, 7, bit(8));
  for (let i = 9; i < 15; i++) m.set(8, 14 - i, bit(i));
  // The second copy: along row 8 under the top right finder, and up column 8 beside the bottom left one.
  for (let i = 0; i < 8; i++) m.set(8, n - 1 - i, bit(i));
  for (let i = 8; i < 15; i++) m.set(n - 15 + i, 8, bit(i));
  m.set(n - 8, 8, true);
}

/** Lays the codewords in two-column zigzags from the bottom right, skipping the fixed modules and the timing column. */
function drawCodewords(m: Matrix, codewords: Uint8Array): void {
  const n = m.size;
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < n; v++) {
      const row = upward ? n - 1 - v : v;
      for (let j = 0; j < 2; j++) {
        const col = right - j;
        if (m.fixed[row]![col]) continue;
        // What is left over after the last codeword (the remainder bits) stays light before masking.
        m.dark[row]![col] = i < codewords.length * 8 && ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }
}

/** The eight masks: whether the module at (row, col) is flipped. */
export const MASKS: ReadonlyArray<(row: number, col: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyMask(m: Matrix, mask: number): void {
  const f = MASKS[mask]!;
  for (let r = 0; r < m.size; r++) for (let c = 0; c < m.size; c++) if (!m.fixed[r]![c] && f(r, c)) m.dark[r]![c] = !m.dark[r]![c];
}

/** The penalty of a finished matrix (the four rules of the standard); the mask with the lowest is used. */
export function penalty(dark: boolean[][]): number {
  const n = dark.length;
  let score = 0;
  const lines: boolean[][] = [];
  for (let i = 0; i < n; i++) {
    lines.push(dark[i]!);
    lines.push(dark.map((row) => row[i]!));
  }
  const finderLike = [true, false, true, true, true, false, true];
  for (const line of lines) {
    // Rule 1: five or more of a colour in a row.
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += 3 + run - 5;
        run = 1;
      }
    }
    // Rule 3: something that looks like a finder, with four light modules on one side.
    for (let i = 0; i + 7 <= n; i++) {
      if (!finderLike.every((v, k) => line[i + k] === v)) continue;
      const lightBefore = [1, 2, 3, 4].every((k) => i - k < 0 || !line[i - k]);
      const lightAfter = [0, 1, 2, 3].every((k) => i + 7 + k >= n || !line[i + 7 + k]);
      if (lightBefore) score += 40;
      if (lightAfter) score += 40;
    }
  }
  // Rule 2: blocks of 2 × 2 of one colour.
  for (let r = 0; r + 1 < n; r++) {
    for (let c = 0; c + 1 < n; c++) {
      const v = dark[r]![c];
      if (dark[r]![c + 1] === v && dark[r + 1]![c] === v && dark[r + 1]![c + 1] === v) score += 3;
    }
  }
  // Rule 4: far from half dark.
  const total = n * n;
  const darkCount = dark.reduce((s, row) => s + row.filter(Boolean).length, 0);
  score += (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/**
 * The QR code of a text (UTF-8, byte mode, level M), in the smallest version from 1 to 10 that holds it. `mask` forces a
 * mask (for tests that compare with another encoder); without it the one with the lowest penalty is used.
 */
export function encodeQr(text: string, opts: { mask?: number; minVersion?: number } = {}): Qr {
  const bytes = new TextEncoder().encode(text);
  let version = Math.max(1, opts.minVersion ?? 1);
  while (version <= MAX_VERSION && bytes.length > byteCapacity(version)) version++;
  if (version > MAX_VERSION) throw new RangeError(`too long for a QR code of version ${MAX_VERSION} (at most ${byteCapacity(MAX_VERSION)} bytes)`);
  const codewords = interleave(dataBits(bytes, version), version);
  const build = (mask: number): Matrix => {
    const m = new Matrix(17 + 4 * version);
    drawFunctionPatterns(m, version);
    drawCodewords(m, codewords);
    applyMask(m, mask);
    drawFormat(m, mask);
    return m;
  };
  let best: { m: Matrix; mask: number; score: number } | null = null;
  for (let mask = 0; mask < 8; mask++) {
    if (opts.mask !== undefined && mask !== opts.mask) continue;
    const m = build(mask);
    const score = opts.mask !== undefined ? 0 : penalty(m.dark);
    if (!best || score < best.score) best = { m, mask, score };
  }
  return { version, mask: best!.mask, size: best!.m.size, modules: best!.m.dark };
}

/** An SVG path of the dark modules, one unit per module, moved in by the quiet zone (`margin` modules on each side). */
export function qrPath(qr: Qr, margin = 4): string {
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!qr.modules[r]![c]) continue;
      // Neighbouring dark modules of a row are one rectangle: a shorter path, and no hairlines between them.
      let w = 1;
      while (c + w < qr.size && qr.modules[r]![c + w]) w++;
      parts.push(`M${c + margin} ${r + margin}h${w}v1h-${w}z`);
      c += w - 1;
    }
  }
  return parts.join('');
}

/** The SVG element for a page: black on white whatever the theme (a camera needs the contrast), `px` wide. */
export function qrSvg(qr: Qr, px = 220, margin = 4): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const side = qr.size + 2 * margin;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${side} ${side}`);
  svg.setAttribute('width', String(px));
  svg.setAttribute('height', String(px));
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(side));
  bg.setAttribute('height', String(side));
  bg.setAttribute('fill', '#fff');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', qrPath(qr, margin));
  path.setAttribute('fill', '#000');
  svg.append(bg, path);
  return svg;
}
