// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { globalShift, profiles, TurnPredictor } from '../web/turn-predict.ts';

/** A repeatable random number generator (mulberry32), so that a failure can be replayed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A wide strip of smooth random texture, like a game's scenery seen as a profile. */
function scenery(length: number, seed: number): Float64Array {
  const rnd = random(seed);
  const raw = new Float64Array(length).map(() => rnd() * 200 - 100);
  const out = new Float64Array(length);
  // A short box blur: real pictures are smooth at the scale of a downscaled frame.
  for (let i = 0; i < length; i++) {
    let s = 0;
    let n = 0;
    for (let k = -2; k <= 2; k++) {
      if (i + k >= 0 && i + k < length) {
        s += raw[i + k];
        n++;
      }
    }
    out[i] = s / n;
  }
  return out;
}

/** The scenery seen from position `at` (fractional, by linear interpolation), `width` samples wide, with noise. */
function view(world: Float64Array, at: number, width: number, noise = 0, rnd: () => number = Math.random): Float32Array {
  const out = new Float32Array(width);
  for (let i = 0; i < width; i++) {
    const p = at + i;
    const k = Math.floor(p);
    const f = p - k;
    out[i] = world[k] * (1 - f) + world[k + 1] * f + (rnd() - 0.5) * 2 * noise;
  }
  return out;
}

describe('the shift between two profiles (globalShift)', () => {
  const world = scenery(400, 1);

  it('finds a whole shift both ways, with the sign of the motion of the content', () => {
    // The camera moves right by 7 samples, so the content moves left: next[i] = prev[i + 7], a shift of -7.
    const prev = view(world, 100, 128);
    assert.ok(Math.abs(globalShift(prev, view(world, 107, 128), 20).shift + 7) < 0.01);
    assert.ok(Math.abs(globalShift(prev, view(world, 95, 128), 20).shift - 5) < 0.01);
    const same = globalShift(prev, prev, 20);
    assert.equal(same.shift, 0);
    assert.ok(same.confidence > 0.8, `confidence ${same.confidence}`);
  });

  it('finds a shift between samples, also with noise', () => {
    const rnd = random(2);
    for (const move of [0.3, -2.6, 4.5, -0.8]) {
      const prev = view(world, 150, 128, 2, rnd);
      const next = view(world, 150 - move, 128, 2, rnd);
      const got = globalShift(prev, next, 16);
      assert.ok(Math.abs(got.shift - move) < 0.25, `moved ${move}, found ${got.shift}`);
      assert.ok(got.confidence > 0.5, `confidence ${got.confidence}`);
    }
  });

  it('is not sure of anything in a flat picture', () => {
    const rnd = random(3);
    const flat = (): Float32Array => new Float32Array(128).map(() => (rnd() - 0.5) * 4);
    const got = globalShift(flat(), flat(), 16);
    assert.ok(got.confidence < 0.2, `confidence ${got.confidence}`);
    assert.deepEqual(globalShift(new Float32Array(128), new Float32Array(128), 16), { shift: 0, confidence: 0 });
  });

  it('is not sure of a faint pattern, even one that moves: the video coding\'s own blocks look like that', () => {
    const world = scenery(400, 5);
    const faint = (at: number): Float32Array => view(world, at, 128).map((v) => v * 0.01);
    const strong = globalShift(view(world, 100, 128), view(world, 97, 128), 16);
    const weak = globalShift(faint(100), faint(97), 16);
    assert.ok(strong.confidence > 0.5, `a real picture: ${strong.confidence}`);
    assert.equal(weak.confidence, 0);
  });
});

describe('the brightness profiles of a picture (profiles)', () => {
  /** A 2D picture of a scene seen from (ox, oy), with a HUD band at the top that does not move. */
  function picture(ox: number, oy: number, w: number, h: number): Uint8ClampedArray {
    const img = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const X = x + ox;
        const Y = y + oy;
        const v = 128 + 50 * Math.sin(X * 0.21) + 30 * Math.sin(X * 0.057 + 1) + 40 * Math.sin(Y * 0.17) + 20 * Math.cos(Y * 0.071 + X * 0.013);
        const hud = y < h * 0.15 ? (x % 7 < 3 ? 255 : 0) : v;
        const p = (y * w + x) * 4;
        img[p] = hud;
        img[p + 1] = hud;
        img[p + 2] = hud;
        img[p + 3] = 255;
      }
    }
    return img;
  }

  it('lets the picture motion be found on both axes, past a fixed HUD', () => {
    const a = profiles(picture(0, 0, 128, 72), 128, 72);
    const b = profiles(picture(6, -3, 128, 72), 128, 72);
    assert.equal(a.cols.length, 128);
    assert.equal(a.rows.length, 72);
    assert.equal(Math.round(globalShift(a.cols, b.cols, 16).shift), -6);
    assert.equal(Math.round(globalShift(a.rows, b.rows, 10).shift), 3);
  });

  it('has a zero mean, so that a brighter picture is not motion; and reads one byte per pixel too', () => {
    const grey = new Uint8Array(32 * 16).map((_, i) => (i % 32) * 4 + 40);
    const { cols, rows } = profiles(grey, 32, 16, false);
    assert.ok(Math.abs(cols.reduce((s, v) => s + v, 0)) < 1e-3);
    assert.ok(Math.abs(rows.reduce((s, v) => s + v, 0)) < 1e-3);
    assert.ok(Math.abs(cols[31] - cols[0] - 31 * 4) < 1e-3, 'a column is the mean of its pixels');
    const brighter = profiles(grey.map((v) => v + 50), 32, 16, false);
    assert.ok(brighter.cols.every((v, i) => Math.abs(v - cols[i]) < 1e-3));
  });
});

/**
 * A pretend game: a right stick that changes every 150 to 600 ms, and a camera that moves the content at k * stick, seen
 * on the page `lag` ms (plus up to 5 ms of jitter either way) after the stick was sent, at 60 frames a second.
 * `motion` replaces the camera with another source of motion (for the cases where the stick is not the cause).
 */
interface Game {
  end: number;
  inputs: Array<{ t: number; x: number; y: number }>;
  /** Content position (fractions of the picture) at time t, from the stick up to t. */
  pos: (t: number) => { x: number; y: number };
  /** Frames: the time each was captured and the time it was shown. */
  frames: Array<{ captured: number; shown: number }>;
}

function game(seed: number, opts: { lag: number; kx: number; ky: number; seconds: number; stick?: boolean; motion?: (t: number) => { x: number; y: number } }): Game {
  const rnd = random(seed);
  const end = opts.seconds * 1000;
  // The stick, one value per ms, and its running integral (stick * seconds), so that positions are exact.
  const sx = new Float64Array(end + 1);
  const sy = new Float64Array(end + 1);
  const inputs: Game['inputs'] = [];
  if (opts.stick !== false) {
    for (let t = 200; t < end; ) {
      const len = 150 + Math.floor(rnd() * 450);
      const x = rnd() < 0.3 ? 0 : rnd() * 2 - 1;
      const y = rnd() < 0.5 ? 0 : rnd() * 2 - 1;
      inputs.push({ t, x, y });
      for (let k = t; k < Math.min(end, t + len); k++) {
        sx[k] = x;
        sy[k] = y;
      }
      t += len;
    }
  }
  const cx = new Float64Array(end + 2);
  const cy = new Float64Array(end + 2);
  for (let k = 0; k <= end; k++) {
    cx[k + 1] = cx[k] + sx[k] / 1000;
    cy[k + 1] = cy[k] + sy[k] / 1000;
  }
  const at = (c: Float64Array, s: Float64Array, t: number): number => {
    const k = Math.max(0, Math.min(end, Math.floor(t)));
    return c[k] + s[k] * (t - k) / 1000;
  };
  const pos = opts.motion ?? ((t: number) => ({ x: opts.kx * at(cx, sx, t), y: opts.ky * at(cy, sy, t) }));
  const frames: Game['frames'] = [];
  for (let n = 0; ; n++) {
    const captured = n * (1000 / 60);
    const shown = captured + opts.lag + (rnd() - 0.5) * 10;
    if (shown > end) break;
    frames.push({ captured, shown });
  }
  return { end, inputs, pos, frames };
}

/**
 * Plays the game into a predictor in time order. Every 7 ms it asks for the offset and compares it with the truth: the
 * motion commanded since the frame on screen was captured. Returns the RMS of the error and of the truth over the queries
 * made after `from` ms, so that a run is judged once the predictor had time to learn.
 */
function play(g: Game, p: TurnPredictor, seed: number, from: number, noise = 0.002): { err: number; truth: number; queries: number; readyQueries: number } {
  const rnd = random(seed);
  type Event = { t: number; order: number; run: () => void };
  const events: Event[] = [];
  let onScreen: { captured: number; shown: number } | null = null;
  let sumErr = 0;
  let sumTruth = 0;
  let queries = 0;
  let readyQueries = 0;
  for (const i of g.inputs) events.push({ t: i.t, order: 0, run: () => p.input(i.t, i.x, i.y) });
  for (let n = 1; n < g.frames.length; n++) {
    const f = g.frames[n];
    const before = g.frames[n - 1];
    events.push({
      t: f.shown,
      order: 1,
      run: () => {
        const a = g.pos(before.captured);
        const b = g.pos(f.captured);
        // One frame in ten is a bad match (an explosion, a cut): low confidence and a nonsense motion.
        const bad = rnd() < 0.1;
        const dx = bad ? (rnd() - 0.5) * 0.2 : b.x - a.x + (rnd() - 0.5) * 2 * noise;
        const dy = bad ? (rnd() - 0.5) * 0.2 : b.y - a.y + (rnd() - 0.5) * 2 * noise;
        p.observe(f.shown, dx, dy, bad ? 0.1 : 0.6 + rnd() * 0.4);
        onScreen = f;
      },
    });
  }
  for (let t = 0; t < g.end; t += 7) {
    events.push({
      t,
      order: 2,
      run: () => {
        if (!onScreen || t < from) return;
        const got = p.offset(t);
        const a = g.pos(onScreen.captured);
        const b = g.pos(t);
        const tx = b.x - a.x;
        const ty = b.y - a.y;
        sumErr += (got.x - tx) ** 2 + (got.y - ty) ** 2;
        sumTruth += tx * tx + ty * ty;
        queries++;
        if (got.ready) readyQueries++;
      },
    });
  }
  events.sort((a, b) => a.t - b.t || a.order - b.order);
  for (const e of events) e.run();
  return { err: Math.sqrt(sumErr / Math.max(1, queries)), truth: Math.sqrt(sumTruth / Math.max(1, queries)), queries, readyQueries };
}

describe('the camera turn predictor (TurnPredictor)', () => {
  it('learns the round trip and the gains of a game, and predicts the motion not yet on screen', () => {
    for (const [seed, lag, kx, ky] of [[11, 90, -0.6, 0.4], [12, 150, -0.35, -0.25], [13, 60, 0.8, 0.5]]) {
      const p = new TurnPredictor();
      const g = game(seed, { lag, kx, ky, seconds: 14 });
      const r = play(g, p, seed + 100, 8000);
      const s = p.stats();
      assert.equal(s.ready, true, `seed ${seed}: ${JSON.stringify(s)}`);
      assert.ok(Math.abs(s.lagMs - lag) <= 20, `seed ${seed}: lag ${s.lagMs}, true ${lag}`);
      assert.ok(Math.abs(s.kx / kx - 1) <= 0.15, `seed ${seed}: kx ${s.kx}, true ${kx}`);
      assert.ok(Math.abs(s.ky / ky - 1) <= 0.15, `seed ${seed}: ky ${s.ky}, true ${ky}`);
      // Without prediction the error would be the whole truth; with it, a small part of it.
      assert.ok(r.truth > 0.01, `seed ${seed}: the game moved (${r.truth})`);
      assert.ok(r.err < 0.3 * r.truth, `seed ${seed}: error ${r.err.toFixed(4)} against ${r.truth.toFixed(4)} without prediction`);
      assert.equal(r.readyQueries, r.queries);
    }
  });

  it('learns from motion measured in pictures (profiles and globalShift), the whole way', () => {
    const lag = 100;
    const g = game(21, { lag, kx: -0.5, ky: 0, seconds: 12 });
    const world = scenery(4000, 22);
    const rnd = random(23);
    const width = 128;
    const p = new TurnPredictor();
    // The camera's place in the scenery: turning right (content moving left, a negative x) moves the view to the right.
    const viewAt = (t: number): Float32Array => view(world, 1800 - g.pos(t).x * width, width, 1, rnd);
    const events: Array<{ t: number; run: () => void }> = g.inputs.map((i) => ({ t: i.t, run: () => p.input(i.t, i.x, i.y) }));
    let prev = viewAt(0);
    for (const f of g.frames.slice(1)) {
      events.push({
        t: f.shown,
        run: () => {
          const next = viewAt(f.captured);
          const m = globalShift(prev, next, 16);
          p.observe(f.shown, m.shift / width, 0, m.confidence);
          prev = next;
        },
      });
    }
    events.sort((a, b) => a.t - b.t);
    for (const e of events) e.run();
    const s = p.stats();
    assert.equal(s.ready, true, JSON.stringify(s));
    assert.ok(Math.abs(s.lagMs - lag) <= 20, `lag ${s.lagMs}`);
    assert.ok(Math.abs(s.kx / -0.5 - 1) <= 0.15, `kx ${s.kx}`);
    assert.equal(s.ky, 0, 'an axis that never moved has no gain');
  });

  it('stays silent when the stick is never used, even if the picture moves', () => {
    const p = new TurnPredictor();
    const g = game(31, { lag: 90, kx: 0, ky: 0, seconds: 8, stick: false, motion: (t) => ({ x: Math.sin(t / 700) * 0.2, y: 0 }) });
    const r = play(g, p, 32, 0);
    assert.equal(p.stats().ready, false);
    assert.equal(r.readyQueries, 0);
    assert.deepEqual(p.offset(g.end), { x: 0, y: 0, ready: false });
  });

  it('stays silent when the picture moves in a way the stick does not explain', () => {
    for (const seed of [41, 42, 43]) {
      const p = new TurnPredictor();
      // The stick moves, but the picture follows another, independent stick (a passenger's camera, a cut scene).
      const other = game(seed + 50, { lag: 0, kx: -0.6, ky: 0.4, seconds: 12 });
      const g = game(seed, { lag: 90, kx: 0, ky: 0, seconds: 12, motion: other.pos });
      const r = play(g, p, seed + 100, 0);
      assert.equal(p.stats().ready, false, `seed ${seed}: ${JSON.stringify(p.stats())}`);
      assert.equal(r.readyQueries, 0, `seed ${seed}`);
    }
  });

  it('keeps the shift within the largest allowed, and forgets everything on reset', () => {
    const p = new TurnPredictor({ maxOffset: 0.05 });
    const g = game(51, { lag: 120, kx: -1.2, ky: 0, seconds: 10 });
    play(g, p, 52, 0);
    assert.equal(p.stats().ready, true);
    // Hold the stick fully right for a long time without a new frame: the shift grows to the limit and stops there.
    const t = g.end + 10;
    p.input(t, 1, 0);
    assert.deepEqual(p.offset(t + 2000), { x: -0.05, y: 0, ready: true });
    p.reset();
    assert.deepEqual(p.stats(), { lagMs: 0, kx: 0, ky: 0, fit: 0, samples: 0, ready: false });
    assert.deepEqual(p.offset(t + 2000), { x: 0, y: 0, ready: false });
  });
});
