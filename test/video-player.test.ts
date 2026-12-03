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
