// SPDX-License-Identifier: AGPL-3.0-only
//
// The picture enhancement switch (web/enhance.ts) outside a browser: the sizes the upscalers draw at, the list's words,
// and the <video> way dropping a frame rather than queueing it. The shaders themselves are checked in a real browser
// (npm run e2e, "the WebGL upscalers keep the picture the right way up...").

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ENHANCE_MODES, MAX_OUT, outputSize, parseEnhance, VideoElementOutput, videoOutputSupported } from '../web/enhance.ts';

describe('outputSize: the screen pixels a picture covers when shown whole', () => {
  it('fills the width of a wide box, times the pixel ratio', () => {
    assert.deepEqual(outputSize(960, 540, 2, 1280, 720), { width: 1920, height: 1080 });
  });
  it('is limited by the height in a tall box (a phone held upright), as object-fit: contain shows it', () => {
    assert.deepEqual(outputSize(400, 800, 3, 1280, 720), { width: 1200, height: 675 });
  });
  it('stops at a 4K screen', () => {
    assert.deepEqual(outputSize(3000, 2000, 2, 1280, 720), MAX_OUT);
  });
  it('gives nothing for a picture without a size, and the picture\'s own size for a box not laid out yet', () => {
    assert.deepEqual(outputSize(960, 540, 1, 0, 720), { width: 0, height: 0 });
    assert.deepEqual(outputSize(0, 0, 1, 1280, 720), { width: 1280, height: 720 });
  });
});

describe('parseEnhance', () => {
  it('takes the modes it knows and turns anything else off', () => {
    for (const m of ENHANCE_MODES) assert.equal(parseEnhance(m), m);
    assert.equal(parseEnhance('dlss'), 'off');
    assert.equal(parseEnhance(null), 'off');
  });
});

describe('the <video> way', () => {
  it('drops a frame that finds the track still busy, instead of queueing delay', async (t) => {
    const g = globalThis as Record<string, unknown>;
    const saved = { gen: g.MediaStreamTrackGenerator, ms: g.MediaStream, vf: g.VideoFrame };
    t.after(() => Object.assign(g, { MediaStreamTrackGenerator: saved.gen, MediaStream: saved.ms, VideoFrame: saved.vf }));
    assert.equal(videoOutputSupported(), false, 'Node has neither');
    const written: unknown[] = [];
    let finish: () => void = () => {};
    g.MediaStreamTrackGenerator = class {
      writable = { getWriter: () => ({ write: (f: unknown) => (written.push(f), new Promise<void>((r) => (finish = r))), close: async () => {} }) };
      stop(): void {}
    };
    g.MediaStream = class {};
    g.VideoFrame = class {};
    assert.equal(videoOutputSupported(), true);
    const video = { muted: false, playsInline: false, paused: false, srcObject: null as unknown, videoWidth: 0, videoHeight: 0, play: async () => {} };
    const out = new VideoElementOutput(video as unknown as HTMLVideoElement);
    assert.equal(video.muted, true, 'a muted video may play without a tap; the sound goes its own way');
    let closed = 0;
    const frame = (): VideoFrame => ({ displayWidth: 1280, displayHeight: 720, close: () => closed++ }) as unknown as VideoFrame;
    out.draw(frame());
    out.draw(frame());
    assert.equal(written.length, 1, 'the second frame came while the first was being written');
    assert.equal(closed, 1, 'and was let go');
    finish();
    await new Promise((r) => setTimeout(r, 0));
    out.draw(frame());
    assert.equal(written.length, 2, 'once the track is free, the next frame goes');
    assert.deepEqual(out.note && [out.note.inW, out.note.inH], [1280, 720]);
  });
});
