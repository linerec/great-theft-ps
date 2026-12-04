// SPDX-License-Identifier: AGPL-3.0-only
//
// Camera turn prediction (experimental), the idea of a VR headset's late warp: when the player moves the right stick, the
// picture only starts to turn after the whole round trip to the console and back (60 to 150 ms). This file learns, while
// the person plays, how long that round trip is and how far the picture moves per second of stick, so that the page can
// shift the newest frame at once by the part of the turn that the console has been asked for but not shown yet. The
// real frames correct it: the prediction only ever covers the last round trip, so its errors do not add up.
//
// Pure logic, no DOM: the page measures the motion between shown frames (profiles() and globalShift() on a small grey
// copy of the picture) and draws the shift that offset() returns.

/** How far the content of one profile moved to give the other, and how sure the match is. */
export interface Shift {
  /** In profile samples; positive when the content moved right (or down): next[i] ~ prev[i - shift]. */
  shift: number;
  /** 0..1: 0 for a flat picture where every shift fits as well as any other. */
  confidence: number;
}

/**
 * The shift between two brightness profiles, by trying every whole shift in [-maxShift, maxShift] and keeping the one
 * with the smallest mean absolute difference over the part where the two overlap; then a sub-sample step.
 *
 * The sub-sample step fits a "V" (two lines of equal and opposite slope) through the best error and its two neighbours
 * rather than a parabola: the absolute difference between a profile and a shifted copy of itself grows in proportion to
 * the shift, so the error curve is V-shaped near its minimum, and a parabola through a V pulls the answer towards the
 * whole sample.
 *
 * The confidence compares the best error with the mean error over all the shifts tried: a picture with structure fits
 * one shift much better than the others, a flat or noisy one fits them all about the same.
 */
/** A profile whose brightness varies by less than this (root mean square, in 0..255 levels) has nothing to match. */
const MIN_CONTRAST = 1.5;

function rms(a: Float32Array, n: number): number {
  let m = 0;
  for (let i = 0; i < n; i++) m += a[i]!;
  m /= n;
  let v = 0;
  for (let i = 0; i < n; i++) v += (a[i]! - m) ** 2;
  return Math.sqrt(v / n);
}

export function globalShift(prev: Float32Array, next: Float32Array, maxShift: number): Shift {
  const n = Math.min(prev.length, next.length);
  // At least half of the profile must overlap: a match on a sliver of it means nothing.
  const m = Math.max(0, Math.min(Math.floor(maxShift), Math.floor(n / 2)));
  if (n < 3 || m < 1) return { shift: 0, confidence: 0 };
  const err = new Float64Array(2 * m + 1);
  let best = 0;
  let bestErr = Infinity;
  let sum = 0;
  for (let s = -m; s <= m; s++) {
    const lo = Math.max(0, s);
    const hi = Math.min(n, n + s);
    let e = 0;
    for (let i = lo; i < hi; i++) e += Math.abs(next[i] - prev[i - s]);
    e /= hi - lo;
    err[s + m] = e;
    sum += e;
    // On a tie the smaller shift wins, so that two equal (or flat) profiles give 0 rather than -maxShift.
    if (e < bestErr - 1e-12 || (Math.abs(e - bestErr) <= 1e-12 && Math.abs(s) < Math.abs(best))) {
      bestErr = e;
      best = s;
    }
  }
  const mean = sum / err.length;
  // The ratio alone does not know how strong the pattern is: the rows of a picture made only of upright stripes differ
  // by the video coding's own faint blocks, which match from frame to frame as well as a real picture does. Seen in a
  // real browser with a real H.264 encoder: random up-and-down "motion" taken as sure, and the fit spoilt by it.
  const confidence = mean > 0 && Math.min(rms(prev, n), rms(next, n)) >= MIN_CONTRAST ? Math.min(1, Math.max(0, 1 - bestErr / mean)) : 0;
  let frac = 0;
  if (best > -m && best < m) {
    const a = err[best + m - 1];
    const c = err[best + m + 1];
    const slope = Math.max(a, c) - bestErr;
    if (slope > 0) frac = Math.min(0.5, Math.max(-0.5, (a - c) / (2 * slope)));
  }
  return { shift: best + frac, confidence };
}

/**
 * Mean brightness per column and per row of a small picture, each with its mean taken away (so that the picture getting
 * brighter or darker does not look like motion). The columns are averaged over the middle 60 % of the rows only, and the
 * rows over the middle 60 % of the columns: a game's HUD (map, health, ammunition) sits at the edges and does not turn
 * with the camera.
 *
 * `grey` is RGBA (as from getImageData) when `rgba` is true, one byte per pixel otherwise.
 */
export function profiles(grey: Uint8ClampedArray | Uint8Array, w: number, h: number, rgba = true): { cols: Float32Array; rows: Float32Array } {
  const cols = new Float32Array(w);
  const rows = new Float32Array(h);
  const y0 = Math.floor(h * 0.2);
  const y1 = Math.max(y0 + 1, Math.ceil(h * 0.8));
  const x0 = Math.floor(w * 0.2);
  const x1 = Math.max(x0 + 1, Math.ceil(w * 0.8));
  const step = rgba ? 4 : 1;
  for (let y = 0; y < h; y++) {
    const inRows = y >= y0 && y < y1;
    let rowSum = 0;
    let p = y * w * step;
    for (let x = 0; x < w; x++, p += step) {
      // Integer weights of the usual luma (0.30, 0.59, 0.11), in 256ths.
      const v = rgba ? (grey[p] * 77 + grey[p + 1] * 150 + grey[p + 2] * 29) / 256 : grey[p];
      if (inRows) cols[x] += v;
      if (x >= x0 && x < x1) rowSum += v;
    }
    rows[y] = rowSum / (x1 - x0);
  }
  for (let x = 0; x < w; x++) cols[x] /= y1 - y0;
  zeroMean(cols);
  zeroMean(rows);
  return { cols, rows };
}

function zeroMean(a: Float32Array): void {
  if (a.length === 0) return;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i];
  s /= a.length;
  for (let i = 0; i < a.length; i++) a[i] -= s;
}

export interface TurnPredictorOptions {
  /** The round trips tried, in ms. */
  minLagMs?: number;
  maxLagMs?: number;
  lagStepMs?: number;
  /** How fast old observations are forgotten: their weight halves every this many ms of play with the stick. */
  halfLifeMs?: number;
  /** Frames whose match is less sure than this are not learned from. */
  minConfidence?: number;
  /** The share of the observed motion that the stick must explain (0..1) before any prediction is made. */
  minFit?: number;
  /** The same for one axis alone, before its gain is used (lower: one axis can carry less motion than the noise). */
  minAxisFit?: number;
  /**
   * The weight of observations (about a frame each, before forgetting) needed before any prediction is made. With fewer,
   * one of the many lags tried fits motion that has nothing to do with the stick by chance: in the tests, a picture
   * moving on its own was "explained" up to 70 % after 30 frames, 42 % after 60, while a real fit stayed above 70 %.
   */
  minSamples?: number;
  /** Seconds of full stick (weighted like the samples) an axis must have seen before its gain is used. */
  minActiveS?: number;
  /** Gains (picture per second at full stick) outside this range are taken as a wrong fit, not a game. */
  minGain?: number;
  maxGain?: number;
  /** The largest shift offset() returns, as a fraction of the picture. */
  maxOffset?: number;
  /** How much stick history is kept, in ms (more than maxLagMs plus the longest wait for a frame). */
  historyMs?: number;
}

const DEFAULTS: Required<TurnPredictorOptions> = {
  minLagMs: 30,
  maxLagMs: 400,
  lagStepMs: 10,
  halfLifeMs: 4000,
  minConfidence: 0.3,
  minFit: 0.6,
  minAxisFit: 0.4,
  minSamples: 90,
  minActiveS: 0.25,
  minGain: 0.01,
  maxGain: 5,
  maxOffset: 0.12,
  historyMs: 3000,
};

export interface TurnStats {
  lagMs: number;
  /** Picture widths (kx) and heights (ky) per second at full stick; the sign included (turning right moves the content left). */
  kx: number;
  ky: number;
  /** The share of the observed motion explained by the stick at that lag (0..1). */
  fit: number;
  /** The weight of the observations learned from, after forgetting. */
  samples: number;
  ready: boolean;
}

/**
 * Learns, from the stick values sent and the motion seen in the picture, the round trip L and the gains, and predicts the
 * motion not yet visible.
 *
 * The model: the content moves at k * stick(t - L). Between two shown frames at p and t it moves k * (integral of the
 * stick from p - L to t - L). For every lag tried, the integral is the regressor of a least-squares fit through zero of
 * the observed motion (one per axis); the lag whose fit explains the most of the motion wins. The sums are kept with
 * exponential forgetting, so each new frame costs one pass over the lags tried (38 by default) and nothing grows.
 */
export class TurnPredictor {
  private readonly o: Required<TurnPredictorOptions>;
  private readonly lags: Float64Array;
  // The stick history: the times of the changes, the values from then on, and the integral of the stick (stick * seconds)
  // up to each change, so that any integral is two lookups. Entries before `hs` are dead and dropped in batches.
  private ht: number[] = [];
  private hx: number[] = [];
  private hy: number[] = [];
  private cx: number[] = [];
  private cy: number[] = [];
  private hs = 0;
  // Per lag tried: sums of w*u^2 and w*u*d per axis, and of w*|u| (how much the stick was used).
  private readonly suuX: Float64Array;
  private readonly sudX: Float64Array;
  private readonly suuY: Float64Array;
  private readonly sudY: Float64Array;
  private readonly sabsX: Float64Array;
  private readonly sabsY: Float64Array;
  private readonly ux: Float64Array;
  private readonly uy: Float64Array;
  private sddX = 0;
  private sddY = 0;
  private weight = 0;
  private lastLearnAt = NaN;
  private lastFrameAt = NaN;
  private lag = NaN;
  private fit = 0;
  private kx = 0;
  private ky = 0;
  private isReady = false;

  constructor(options: TurnPredictorOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
    const count = Math.max(1, Math.floor((this.o.maxLagMs - this.o.minLagMs) / this.o.lagStepMs) + 1);
    this.lags = new Float64Array(count);
    for (let j = 0; j < count; j++) this.lags[j] = this.o.minLagMs + j * this.o.lagStepMs;
    this.suuX = new Float64Array(count);
    this.sudX = new Float64Array(count);
    this.suuY = new Float64Array(count);
    this.sudY = new Float64Array(count);
    this.sabsX = new Float64Array(count);
    this.sabsY = new Float64Array(count);
    this.ux = new Float64Array(count);
    this.uy = new Float64Array(count);
  }

  /** Forgets everything (a new game, a new session, a different camera). */
  reset(): void {
    this.ht = [];
    this.hx = [];
    this.hy = [];
    this.cx = [];
    this.cy = [];
    this.hs = 0;
    for (const a of [this.suuX, this.sudX, this.suuY, this.sudY, this.sabsX, this.sabsY]) a.fill(0);
    this.sddX = 0;
    this.sddY = 0;
    this.weight = 0;
    this.lastLearnAt = NaN;
    this.lastFrameAt = NaN;
    this.lag = NaN;
    this.fit = 0;
    this.kx = 0;
    this.ky = 0;
    this.isReady = false;
  }

  /** The right stick sent to the console at t (ms), -1..1 per axis; it holds until the next call. */
  input(t: number, x: number, y: number): void {
    // A stick that has not quite come back to the centre is the centre: it must not count as use of the stick.
    const vx = Math.abs(x) < 1e-3 ? 0 : x;
    const vy = Math.abs(y) < 1e-3 ? 0 : y;
    const n = this.ht.length;
    if (n > this.hs) {
      const last = n - 1;
      const at = Math.max(t, this.ht[last]);
      if (this.hx[last] === vx && this.hy[last] === vy) return;
      if (at === this.ht[last]) {
        // A second value at the same moment replaces the first; the integral up to that moment does not change.
        this.hx[last] = vx;
        this.hy[last] = vy;
        return;
      }
      const dt = (at - this.ht[last]) / 1000;
      this.ht.push(at);
      this.cx.push(this.cx[last] + this.hx[last] * dt);
      this.cy.push(this.cy[last] + this.hy[last] * dt);
      this.hx.push(vx);
      this.hy.push(vy);
      this.prune(at);
    } else {
      this.ht.push(t);
      this.cx.push(0);
      this.cy.push(0);
      this.hx.push(vx);
      this.hy.push(vy);
    }
  }

  /** The frame now on screen was shown at t, without a measurement of its motion. */
  frameShown(t: number): void {
    this.lastFrameAt = t;
  }

  /**
   * A new frame was shown at t (ms), and its content moved by dx, dy (fractions of the picture's width and height,
   * positive right and down) since the frame shown before it.
   */
  observe(t: number, dx: number, dy: number, confidence: number): void {
    const prev = this.lastFrameAt;
    this.lastFrameAt = t;
    if (!(prev < t)) return;
    // A cut, a menu or a bad match: a jump of a quarter of the picture between two frames is not a camera turn.
    if (!(confidence >= this.o.minConfidence) || !Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) > 0.25 || Math.abs(dy) > 0.25) return;
    const count = this.lags.length;
    let used = false;
    for (let j = 0; j < count; j++) {
      const L = this.lags[j];
      const ux = this.integral(this.cx, this.hx, t - L) - this.integral(this.cx, this.hx, prev - L);
      const uy = this.integral(this.cy, this.hy, t - L) - this.integral(this.cy, this.hy, prev - L);
      this.ux[j] = ux;
      this.uy[j] = uy;
      if (ux !== 0 || uy !== 0) used = true;
    }
    // While the stick stayed centred over every lag tried, the picture's motion is the game's own (walking, a cut scene):
    // it says nothing about the stick and would only blur the fit.
    if (!used) return;
    const decay = Number.isFinite(this.lastLearnAt) ? Math.pow(0.5, Math.max(0, t - this.lastLearnAt) / this.o.halfLifeMs) : 1;
    this.lastLearnAt = t;
    this.sddX = this.sddX * decay + dx * dx;
    this.sddY = this.sddY * decay + dy * dy;
    this.weight = this.weight * decay + 1;
    for (let j = 0; j < count; j++) {
      const ux = this.ux[j];
      const uy = this.uy[j];
      this.suuX[j] = this.suuX[j] * decay + ux * ux;
      this.sudX[j] = this.sudX[j] * decay + ux * dx;
      this.sabsX[j] = this.sabsX[j] * decay + Math.abs(ux);
      this.suuY[j] = this.suuY[j] * decay + uy * uy;
      this.sudY[j] = this.sudY[j] * decay + uy * dy;
      this.sabsY[j] = this.sabsY[j] * decay + Math.abs(uy);
    }
    this.refit();
  }

  /**
   * The shift (fractions of the picture's width and height) to draw the newest frame with, or zero until the model is
   * sure enough.
   *
   * The frame on screen was shown at f, so its content shows the stick up to f - L. Every stick value sent since then,
   * up to now, will move the picture but is not in it yet: the shift is k * (integral of the stick from f - L to now).
   * Stopping at now - L instead would only make the old frame look like the frame due now, which still lags by the
   * whole round trip; going to now shows where the camera is going to be, which is what hides the lag. A new frame moves
   * f forward, so the part it now shows leaves the integral exactly as it enters the picture: the real frames correct
   * the prediction, and an error in k or L only ever affects the last round trip instead of adding up.
   */
  offset(now: number): { x: number; y: number; ready: boolean } {
    if (!this.isReady || !Number.isFinite(this.lastFrameAt) || this.ht.length <= this.hs) return { x: 0, y: 0, ready: false };
    const from = this.lastFrameAt - this.lag;
    const to = Math.max(from, now);
    const max = this.o.maxOffset;
    const x = this.kx * (this.integral(this.cx, this.hx, to) - this.integral(this.cx, this.hx, from));
    const y = this.ky * (this.integral(this.cy, this.hy, to) - this.integral(this.cy, this.hy, from));
    // "+ 0" turns a -0 (a zero gain times a negative integral) into 0, so that "no shift" is one value.
    return { x: Math.min(max, Math.max(-max, x)) + 0, y: Math.min(max, Math.max(-max, y)) + 0, ready: true };
  }

  stats(): TurnStats {
    return { lagMs: Number.isFinite(this.lag) ? this.lag : 0, kx: this.kx, ky: this.ky, fit: this.fit, samples: this.weight, ready: this.isReady };
  }

  /** The integral of one axis of the stick from the first value kept up to time t (stick * seconds). */
  private integral(cum: number[], val: number[], t: number): number {
    let lo = this.hs;
    let hi = this.ht.length - 1;
    if (hi < lo || t <= this.ht[lo]) return hi < lo ? 0 : cum[lo];
    // The last change at or before t.
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.ht[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return cum[lo] + val[lo] * (t - this.ht[lo]) / 1000;
  }

  private prune(now: number): void {
    const cutoff = now - this.o.historyMs;
    // Keep the last change before the cutoff: it gives the stick's value from then on.
    while (this.hs + 1 < this.ht.length && this.ht[this.hs + 1] <= cutoff) this.hs++;
    if (this.hs > 256) {
      this.ht = this.ht.slice(this.hs);
      this.hx = this.hx.slice(this.hs);
      this.hy = this.hy.slice(this.hs);
      this.cx = this.cx.slice(this.hs);
      this.cy = this.cy.slice(this.hs);
      this.hs = 0;
    }
  }

  /** The share of the observed motion that the stick at lag j explains (R^2 of the fit through zero, both axes). */
  private explained(j: number): number {
    const den = this.sddX + this.sddY;
    if (!(den > 0)) return 0;
    let num = 0;
    if (this.suuX[j] > 1e-12) num += (this.sudX[j] * this.sudX[j]) / this.suuX[j];
    if (this.suuY[j] > 1e-12) num += (this.sudY[j] * this.sudY[j]) / this.suuY[j];
    return num / den;
  }

  /**
   * The gain of one axis at lag j, or 0 when that axis is not known well enough: too little use of the stick, or a fit
   * of that axis alone that explains too little of its motion (a game that does not move the picture on that axis would
   * otherwise get a small gain out of the noise, and the picture would drift for nothing).
   */
  private gainAt(j: number, sud: Float64Array, suu: Float64Array, sabs: Float64Array, sdd: number): number {
    if (!(suu[j] > 1e-12) || !(sdd > 0) || sabs[j] < this.o.minActiveS) return 0;
    if ((sud[j] * sud[j]) / suu[j] / sdd < this.o.minAxisFit) return 0;
    return sud[j] / suu[j];
  }

  private refit(): void {
    const count = this.lags.length;
    let best = 0;
    let bestFit = -1;
    for (let j = 0; j < count; j++) {
      const f = this.explained(j);
      if (f > bestFit) {
        bestFit = f;
        best = j;
      }
    }
    // Between the lags tried, by a parabola through the best and its neighbours (the fit is smooth in the lag).
    let step = 0;
    if (best > 0 && best < count - 1) {
      const a = this.explained(best - 1);
      const c = this.explained(best + 1);
      const curve = a - 2 * bestFit + c;
      if (curve < 0) step = Math.min(0.5, Math.max(-0.5, (0.5 * (a - c)) / curve));
    }
    const found = this.lags[best] + step * this.o.lagStepMs;
    // The sums already average a few seconds; this only stops the lag from jumping between two near-equal lags.
    this.lag = Number.isFinite(this.lag) ? this.lag + 0.1 * (found - this.lag) : found;
    this.fit = Math.max(0, bestFit);

    // The gains at the smoothed lag, between the two lags tried around it.
    const pos = Math.min(count - 1, Math.max(0, (this.lag - this.o.minLagMs) / this.o.lagStepMs));
    const j0 = Math.floor(pos);
    const j1 = Math.min(count - 1, j0 + 1);
    const w = pos - j0;
    const plausible = (k: number): number => (Math.abs(k) >= this.o.minGain && Math.abs(k) <= this.o.maxGain ? k : 0);
    const kx0 = this.gainAt(j0, this.sudX, this.suuX, this.sabsX, this.sddX);
    const kx1 = this.gainAt(j1, this.sudX, this.suuX, this.sabsX, this.sddX);
    const ky0 = this.gainAt(j0, this.sudY, this.suuY, this.sabsY, this.sddY);
    const ky1 = this.gainAt(j1, this.sudY, this.suuY, this.sabsY, this.sddY);
    this.kx = plausible(kx0 + (kx1 - kx0) * w);
    this.ky = plausible(ky0 + (ky1 - ky0) * w);
    // A best fit at the shortest or longest lag tried is not a peak: the round trip is outside the range, or the motion
    // only looks like the stick by chance (in the tests, the one picture moving on its own that got past the other rules
    // in 60 tries did so at the shortest lag).
    const interior = best > 0 && best < count - 1;
    this.isReady = interior && this.weight >= this.o.minSamples && this.fit >= this.o.minFit && (this.kx !== 0 || this.ky !== 0);
  }
}
