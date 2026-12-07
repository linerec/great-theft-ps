// SPDX-License-Identifier: AGPL-3.0-only
//
// The page's video player outside a browser: what it says when it cannot show the picture.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CODEC } from '../src/bridge/protocol.ts';
import { VideoPlayer } from '../web/video-player.ts';

const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
const h264 = { codec: CODEC.H264, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 };

describe('the video player says why there is no picture', () => {
  it('calls onError once for each new reason, and not again while the reason stays', () => {
    assert.equal(typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder, 'undefined', 'Node has no WebCodecs: the reason here');
    const p = new VideoPlayer(canvas);
    const said: string[] = [];
    p.onError = (m) => said.push(m);
    p.push(h264, new Uint8Array([0, 0, 0, 1, 0x67]));
    p.push({ ...h264, frameId: 2 }, new Uint8Array([0, 0, 0, 1, 0x67]));
    assert.deepEqual(said, ['WebCodecs is not available in this browser'], 'once, not for every frame');
    p.push({ ...h264, codec: 99 as never, frameId: 3 }, new Uint8Array(1));
    assert.equal(said.length, 2, 'a new reason is said too');
    assert.match(said[1]!, /unsupported codec 99/);
    assert.equal(p.error, said[1]);
  });
});

describe('the video player counts what the screen saw by the clock', () => {
  it('counts a standstill when the page was busy, even if the browser hands evenly spaced refresh times', async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const frames: Array<(at: number) => void> = [];
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
    t.after(() => {
      g.VideoDecoder = saved.VideoDecoder;
      g.EncodedVideoChunk = saved.EncodedVideoChunk;
      g.requestAnimationFrame = saved.raf;
      g.cancelAnimationFrame = saved.caf;
    });
    // A decoder that gives every frame back at once, and refresh callbacks that the test runs by hand.
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #output: (f: unknown) => void;
      constructor(o: { output: (f: unknown) => void }) { this.#output = o.output; }
      configure(): void {}
      decode(chunk: { timestamp: number }): void { this.#output({ timestamp: chunk.timestamp, displayWidth: 2, displayHeight: 2, close() {} }); }
      close(): void {}
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = (f: (at: number) => void) => frames.push(f);
    g.cancelAnimationFrame = () => {};
    const p = new VideoPlayer(canvas);
    p.setPlayout({ fixedDelayMs: 30 });
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
    const refresh = (browserSays: number): void => {
      const f = frames.shift();
      if (f) f(browserSays);
    };
    // 60 frames a second for 3 s, so that the pace is learned; then each frame waits 30 ms and goes out on a refresh.
    let held = 0;
    for (let i = 0; i < 180; i++) {
      const at = i * 16.7;
      now = at + held;
      p.push({ codec: CODEC.H264, key: i === 0, frameId: i + 1, inputSeq: 0, ptsMs: at }, i === 0 ? sps : new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
      if (i === 150) held = 0; // from here on measured
      if (i === 150) p.meter.take();
      // Around frame 160 the page's thread is held up for 100 ms; the browser hands the refresh after it the time it was due.
      if (i === 160) now += 100;
      while (frames.length) {
        now = Math.max(now, at + 34);
        refresh(at + 34);
      }
      if (i === 160) now -= 100;
    }
    const seen = p.meter.take();
    assert.ok(p.playout.intervalMs > 15 && p.playout.intervalMs < 18, `pace ${p.playout.intervalMs}`);
    assert.ok(seen.shown > 20, `${seen.shown} shown`);
    assert.ok(seen.hitches >= 1, 'the 100 ms standstill is counted');
    assert.ok(seen.gapMaxMs > 60, `longest standstill ${seen.gapMaxMs} ms`);
  });
});

describe('a burst of frames that are all due at once', () => {
  it('draws the newest on the next refresh, counts the others as skipped, and draws the first of a quiet moment at once', (t) => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const frames: Array<(at: number) => void> = [];
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
    t.after(() => Object.assign(g, { VideoDecoder: saved.VideoDecoder, EncodedVideoChunk: saved.EncodedVideoChunk, requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf }));
    let drawn = 0;
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #output: (f: unknown) => void;
      constructor(o: { output: (f: unknown) => void }) { this.#output = o.output; }
      configure(): void {}
      decode(chunk: { timestamp: number }): void { this.#output({ timestamp: chunk.timestamp, displayWidth: 2, displayHeight: 2, close() {} }); }
      close(): void {}
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = (f: (at: number) => void) => frames.push(f);
    g.cancelAnimationFrame = () => {};
    const counting = { width: 0, height: 0, getContext: () => ({ drawImage: () => void drawn++ }) } as unknown as HTMLCanvasElement;
    const p = new VideoPlayer(counting);
    p.setPlayout({ mode: 'immediate' });
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
    p.push({ codec: CODEC.H264, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 }, sps);
    assert.equal(drawn, 1, 'the first frame of a quiet moment goes out at once');
    p.meter.take();
    now += 100; // a stall, then five frames at the same moment
    for (let i = 2; i <= 6; i++) p.push({ codec: CODEC.H264, key: false, frameId: i, inputSeq: 0, ptsMs: i * 16.7 }, new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
    assert.equal(drawn, 2, 'only the first of the burst is drawn at once');
    now += 16;
    frames.shift()!(now);
    assert.equal(drawn, 3, 'the newest of the rest on the next refresh');
    const seen = p.meter.take();
    assert.equal(seen.shown, 2);
    assert.equal(seen.skipped, 3);
  });
});

describe('a PNG picture (what a pretend console sends)', () => {
  it('gives the canvas its size with fitCanvas and is counted as shown', async (t) => {
    const g = globalThis as Record<string, unknown>;
    const saved = g.createImageBitmap;
    t.after(() => (g.createImageBitmap = saved));
    g.createImageBitmap = async () => ({ width: 640, height: 360, close() {} });
    const c = { width: 300, height: 150, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const p = new VideoPlayer(c);
    p.fitCanvas = true;
    p.push({ codec: CODEC.PNG, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 }, new Uint8Array([0x89, 0x50]));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(p.decoded, 1);
    assert.deepEqual([c.width, c.height], [640, 360]);
    assert.equal(p.meter.take().shown, 1);
  });
});

describe('the video player asks for the least delay the browser offers', () => {
  it('draws on a low-latency canvas, and tells the pacing when the player gives input', (t) => {
    const asked: unknown[] = [];
    const c = { width: 0, height: 0, getContext: (...a: unknown[]) => (asked.push(a), { drawImage() {} }) } as unknown as HTMLCanvasElement;
    const p = new VideoPlayer(c);
    assert.deepEqual(asked, [['2d', { alpha: false, desynchronized: true }]]);
    let now = 5000;
    t.mock.method(performance, 'now', () => now);
    assert.equal(p.playout.isActive(now), false);
    p.inputActive();
    now += 500;
    assert.equal(p.playout.isActive(now), true, 'for a while after the input');
    now += 1000;
    assert.equal(p.playout.isActive(now), false);
  });
});

describe('camera turn prediction in the player', () => {
  it('keeps the frame on the screen and draws it moved by the turn not shown yet, on every refresh', (t) => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const frames: Array<(at: number) => void> = [];
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
    t.after(() => Object.assign(g, { VideoDecoder: saved.VideoDecoder, EncodedVideoChunk: saved.EncodedVideoChunk, requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf }));
    const closed: number[] = [];
    let made = 0;
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #output: (f: unknown) => void;
      constructor(o: { output: (f: unknown) => void }) { this.#output = o.output; }
      configure(): void {}
      decode(chunk: { timestamp: number }): void {
        const id = ++made;
        this.#output({ id, timestamp: chunk.timestamp, displayWidth: 100, displayHeight: 50, close: () => closed.push(id) });
      }
      close(): void {}
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = (f: (at: number) => void) => frames.push(f);
    g.cancelAnimationFrame = () => {};
    const draws: number[][] = [];
    const cv = { width: 100, height: 50, getContext: () => ({ drawImage: (_f: unknown, ...a: number[]) => void draws.push(a) }) } as unknown as HTMLCanvasElement;
    const p = new VideoPlayer(cv);
    p.setPlayout({ mode: 'immediate' });
    let shift = 0;
    const inputs: number[][] = [];
    const stub = {
      input: (_t: number, x: number, y: number) => void inputs.push([x, y]),
      observe() {},
      frameShown() {},
      offset: () => ({ x: shift, y: 0, ready: true }),
      stats: () => ({ lagMs: 90, kx: -0.5, ky: 0, fit: 0.9, samples: 100, ready: true }),
    };
    p.setTurnPrediction(true, stub as never);
    p.turnInput(0.7, 0);
    assert.deepEqual(inputs, [[0.7, 0]]);
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
    shift = -0.1;
    p.push({ codec: CODEC.H264, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 }, sps);
    assert.deepEqual(closed, [], 'the frame on the screen is kept to be drawn again');
    // Moved 10 px left, and the strip it uncovers on the right filled with the last column stretched.
    assert.deepEqual(draws, [[-10, 0, 100, 50], [99, 0, 1, 50, 90, 0, 10, 50]]);
    // The turn goes on between frames: the next refresh draws the same frame further on.
    draws.length = 0;
    shift = -0.2;
    now += 16;
    frames.shift()!(now);
    assert.deepEqual(draws[0], [-20, 0, 100, 50]);
    // Nothing new to draw when the shift has not changed.
    draws.length = 0;
    frames.shift()!(now);
    assert.deepEqual(draws, []);
    // A new frame replaces the kept one.
    now += 20;
    p.push({ codec: CODEC.H264, key: false, frameId: 2, inputSeq: 0, ptsMs: 16 }, new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
    assert.deepEqual(closed, [1]);
    assert.equal(p.turnStats?.lagMs, 90);
    p.setTurnPrediction(false);
    assert.deepEqual(closed, [1, 2], 'switched off: nothing is kept');
    assert.equal(p.turnStats, null);
  });
});

describe('camera turn prediction reads the picture back only while the stick is in use', () => {
  it('measures no frame while the stick rests, and every frame while it is used', (t) => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame, oc: g.OffscreenCanvas };
    t.after(() => Object.assign(g, { VideoDecoder: saved.VideoDecoder, EncodedVideoChunk: saved.EncodedVideoChunk, requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf, OffscreenCanvas: saved.oc }));
    let reads = 0;
    g.OffscreenCanvas = class {
      getContext() {
        return { drawImage() {}, getImageData: (_x: number, _y: number, w: number, h: number) => (reads++, { data: new Uint8ClampedArray(w * h * 4) }) };
      }
    };
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #output: (f: unknown) => void;
      constructor(o: { output: (f: unknown) => void }) { this.#output = o.output; }
      configure(): void {}
      decode(chunk: { timestamp: number }): void { this.#output({ timestamp: chunk.timestamp, displayWidth: 100, displayHeight: 50, close() {} }); }
      close(): void {}
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    const p = new VideoPlayer({ width: 100, height: 50, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement);
    p.setPlayout({ mode: 'immediate' });
    p.setTurnPrediction(true);
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
    const frame = (i: number): void => {
      now += 17;
      p.push({ codec: CODEC.H264, key: i === 0, frameId: i + 1, inputSeq: 0, ptsMs: i * 17 }, i === 0 ? sps : new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
    };
    for (let i = 0; i < 5; i++) frame(i);
    assert.equal(reads, 0, 'the stick rests');
    p.turnInput(0.6, 0);
    for (let i = 5; i < 10; i++) frame(i);
    assert.equal(reads, 5, 'the stick is used');
    p.turnInput(0, 0);
    now += 1000;
    for (let i = 10; i < 15; i++) frame(i);
    assert.equal(reads, 5, 'it rests again');
  });
});

describe('a picture enhancement takes the frames instead of the canvas', () => {
  it('hands every shown frame to the output, draws nothing on the canvas, and goes back to the canvas without one', (t) => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
    t.after(() => Object.assign(g, { VideoDecoder: saved.VideoDecoder, EncodedVideoChunk: saved.EncodedVideoChunk, requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf }));
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #output: (f: unknown) => void;
      constructor(o: { output: (f: unknown) => void }) { this.#output = o.output; }
      configure(): void {}
      decode(chunk: { timestamp: number }): void { this.#output({ timestamp: chunk.timestamp, displayWidth: 100, displayHeight: 50, close() {} }); }
      close(): void {}
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    let canvasDraws = 0;
    const p = new VideoPlayer({ width: 100, height: 50, getContext: () => ({ drawImage: () => canvasDraws++ }) } as unknown as HTMLCanvasElement);
    p.setPlayout({ mode: 'immediate' });
    p.setTurnPrediction(true); // the output wins over the turn prediction's drawing too
    const got: unknown[] = [];
    p.setOutput({ mode: 'fsr', element: {} as HTMLCanvasElement, note: null, draw: (f) => got.push(f), close() {} });
    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88]);
    const frame = (i: number): void => {
      now += 17;
      p.push({ codec: CODEC.H264, key: i === 0, frameId: i + 1, inputSeq: 0, ptsMs: i * 17 }, i === 0 ? sps : new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]));
    };
    for (let i = 0; i < 4; i++) frame(i);
    assert.equal(got.length, 4);
    assert.equal(canvasDraws, 0);
    assert.equal(p.decoded, 4, 'counted as shown all the same');
    p.setOutput(null);
    p.setTurnPrediction(false);
    frame(4);
    assert.equal(got.length, 4);
    assert.equal(canvasDraws, 1);
  });
});

describe('the video player and HEVC', () => {
  // A real encoder's VPS, SPS and PPS (test/hevc.test.ts: x265, Main, level 4) and the start of an IDR picture.
  const unit = (hex: string): number[] => [0, 0, 0, 1, ...Buffer.from(hex, 'hex')];
  const KEY = Uint8Array.from([
    ...unit('40010c01ffff016000000300900000030000030078959809'),
    ...unit('420101016000000300900000030000030078a00280802d165959a4932bc05a020000030002000003007810'),
    ...unit('4401c172b46240'), ...unit('2601af'),
  ]);
  const hevc = { codec: CODEC.HEVC, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 };

  /** A decoder stand-in: `mode` says whether it gives pictures back, says nothing, or reports an error. */
  const install = (t: import('node:test').TestContext, mode: 'works' | 'silent' | 'error') => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const g = globalThis as Record<string, unknown>;
    const saved = { VideoDecoder: g.VideoDecoder, EncodedVideoChunk: g.EncodedVideoChunk, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };
    t.after(() => Object.assign(g, { VideoDecoder: saved.VideoDecoder, EncodedVideoChunk: saved.EncodedVideoChunk, requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf }));
    const made: Array<{ codec: string; decoded: number; closed: boolean }> = [];
    g.VideoDecoder = class {
      decodeQueueSize = 0;
      #o: { output: (f: unknown) => void; error: (e: Error) => void };
      #me = { codec: '', decoded: 0, closed: false };
      constructor(o: { output: (f: unknown) => void; error: (e: Error) => void }) {
        this.#o = o;
        made.push(this.#me);
      }
      configure(c: { codec: string }): void { this.#me.codec = c.codec; }
      decode(chunk: { timestamp: number }): void {
        this.#me.decoded++;
        if (mode === 'works') this.#o.output({ timestamp: chunk.timestamp, displayWidth: 1280, displayHeight: 720, close() {} });
        if (mode === 'error') this.#o.error(new Error('EncodingError: Decoding error.'));
      }
      close(): void { this.#me.closed = true; }
    };
    g.EncodedVideoChunk = class { constructor(o: object) { Object.assign(this, o); } };
    g.requestAnimationFrame = () => 1;
    g.cancelAnimationFrame = () => {};
    const p = new VideoPlayer(canvas);
    p.setPlayout({ mode: 'immediate' });
    const failed: string[] = [];
    p.onCodecFailed = (codec, reason) => failed.push(`${codec}: ${reason}`);
    return { p, made, failed };
  };

  it('decodes it with the codec string read from the stream, by the name the page says this browser uses', (t) => {
    const { p, made, failed } = install(t, 'works');
    p.hevcPrefix = 'hvc1';
    p.push(hevc, KEY);
    p.push({ ...hevc, key: false, frameId: 2 }, Uint8Array.from(unit('0201d0')));
    t.mock.timers.tick(5000);
    assert.equal(made[0]!.codec, 'hvc1.1.6.L120.90');
    assert.equal(made[0]!.decoded, 2);
    assert.deepEqual(failed, []);
    assert.equal(p.width, 1280);
  });

  it('gives up, once, when no picture comes out within 3 s of the first key frame (a browser that claims support and decodes nothing)', (t) => {
    const { p, made, failed } = install(t, 'silent');
    p.push(hevc, KEY);
    t.mock.timers.tick(2900);
    assert.deepEqual(failed, []);
    t.mock.timers.tick(200);
    assert.equal(failed.length, 1);
    assert.match(failed[0]!, /^hevc: no picture came out of the HEVC decoder in 3 s$/);
    assert.equal(made[0]!.closed, true);
    p.push({ ...hevc, frameId: 2 }, KEY);
    t.mock.timers.tick(5000);
    assert.equal(made.length, 1, 'nothing more is decoded on this stream');
    assert.equal(failed.length, 1);
    p.close();
    p.push({ ...hevc, frameId: 3 }, KEY);
    assert.equal(made.length, 2, 'a new stream tries again');
  });

  it('gives up when the decoder reports an error before its first picture', (t) => {
    const { p, failed } = install(t, 'error');
    p.push(hevc, KEY);
    assert.deepEqual(failed, ['hevc: Error: EncodingError: Decoding error.']);
  });

  it('does not count a hidden tab, which decodes nothing, as a failure', (t) => {
    const { p, failed } = install(t, 'silent');
    p.push(hevc, KEY);
    p.setVisible(false);
    t.mock.timers.tick(10_000);
    assert.deepEqual(failed, []);
  });
});

