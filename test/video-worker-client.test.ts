// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CODEC, type VideoHeader } from '../src/bridge/protocol.ts';
import { VideoPlayer } from '../web/video-player.ts';
import { WorkerVideoPlayer, workerPictureSupported, type WorkerLike } from '../web/video-worker-client.ts';
import { WorkerHost } from '../web/video-worker-host.ts';
import { emptySample, type FromWorker, type ToWorker } from '../web/video-worker-protocol.ts';

const header: VideoHeader = { codec: CODEC.H264, key: true, frameId: 12, inputSeq: 4, ptsMs: 200 };
const h264 = (): Uint8Array => Uint8Array.from([0, 0, 0, 1, 0x65, 1, 2, 3]);

/** A worker that only remembers what it was sent; `say` is the worker speaking. */
class FakeWorker implements WorkerLike {
  sent: Array<{ message: ToWorker; transfer: Transferable[] }> = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message?: string }) => void) | null = null;
  terminated = false;
  postMessage(message: unknown, transfer: Transferable[]): void {
    this.sent.push({ message: message as ToWorker, transfer });
  }
  terminate(): void {
    this.terminated = true;
  }
  say(message: unknown): void {
    this.onmessage?.({ data: message });
  }
  kinds(): string[] {
    return this.sent.map((s) => s.message.t);
  }
}

const PAGE_ORIGIN = 1_800_000_000_000;
function setup(): { worker: FakeWorker; player: WorkerVideoPlayer; canvas: ArrayBuffer } {
  const worker = new FakeWorker();
  const canvas = new ArrayBuffer(1); // stands for the canvas: something that can be handed over
  return { worker, player: new WorkerVideoPlayer(worker, canvas, PAGE_ORIGIN), canvas };
}
const stats = (over: Partial<Extract<FromWorker, { t: 'stats' }>> = {}): FromWorker => ({ t: 'stats', sample: emptySample(), decoded: 0, dropped: 0, resyncs: 0, waiting: 0, gen: 0, delayMs: 0, intervalMs: 0, worstLateMs: 0, ...over });

describe('the page\'s side of the picture worker (WorkerVideoPlayer)', () => {
  it('hands the canvas over first, before anything else it says', () => {
    const { worker, player, canvas } = setup();
    player.fitCanvas = true;
    player.setPlayout({ mode: 'immediate' });
    assert.deepEqual(worker.kinds(), ['canvas', 'fit', 'playout']);
    assert.deepEqual(worker.sent[0]!.transfer, [canvas]);
    assert.equal(player.fitCanvas, true);
    assert.deepEqual(worker.sent[1]!.message, { t: 'fit', fitCanvas: true });
  });

  it('hands each frame on with its bytes, and keeps the frames of a stream from a tab nobody sees (a test picture still goes)', () => {
    const { worker, player } = setup();
    const data = h264();
    player.push(header, data);
    const first = worker.sent[1]!;
    assert.equal(first.message.t, 'push');
    assert.deepEqual(first.transfer, [data.buffer]);
    player.setVisible(false);
    player.setVisible(false);
    player.push({ ...header, key: false }, h264());
    player.push({ ...header, codec: CODEC.PNG }, Uint8Array.from([0x89, 0x50]));
    player.setVisible(true);
    player.push({ ...header, key: false }, h264());
    assert.deepEqual(worker.kinds(), ['canvas', 'push', 'visible', 'push', 'visible', 'push'], 'hidden: one message about it, the H.264 frame kept back, the PNG sent');
    assert.equal((worker.sent[3]!.message as { header: VideoHeader }).header.codec, CODEC.PNG);
  });

  it('counts a frame the worker drew: the counters, the size, and when it was, on the page\'s own clock', () => {
    const { worker, player } = setup();
    const seen: VideoHeader[] = [];
    player.onFrame = (h) => seen.push(h);
    assert.equal(player.lastFrameAt, 0);
    // The worker's clock began 400 ms after the page's; it drew 1000 ms into its own.
    worker.say({ t: 'frame', header, at: PAGE_ORIGIN + 400 + 1000, width: 1920, height: 1080, decoded: 31, dropped: 2 });
    assert.equal(player.lastFrameAt, 1400);
    assert.deepEqual([player.decoded, player.dropped, player.width, player.height], [31, 2, 1920, 1080]);
    assert.deepEqual(seen, [header]);
  });

  it('joins the worker\'s windows into the one the page takes once a second, and starts afresh after it', () => {
    const { worker, player } = setup();
    worker.say(stats({ sample: { ...emptySample(), shown: 15, hitches: 1, gapMaxMs: 52 }, decoded: 15, waiting: 2 }));
    worker.say(stats({ sample: { ...emptySample(), shown: 14, underruns: 2, gapMaxMs: 17, lateMaxMs: 30 }, decoded: 29, dropped: 3, resyncs: 1, waiting: 1 }));
    assert.deepEqual([player.decoded, player.dropped, player.resyncs, player.waiting], [29, 3, 1, 1]);
    assert.deepEqual(player.meter.take(), { ...emptySample(), shown: 29, hitches: 1, underruns: 2, gapMaxMs: 52, lateMaxMs: 30 });
    assert.deepEqual(player.meter.take(), emptySample());
  });

  it('shows a change of pacing at once, and does not take the numbers of the pacing before for the new one\'s', () => {
    const { worker, player } = setup();
    assert.deepEqual(player.playout, { mode: 'smooth', delayMs: 0, intervalMs: 0, worstLateMs: 0 });
    worker.say(stats({ gen: 0, delayMs: 24, intervalMs: 16.683, worstLateMs: 21 }));
    assert.deepEqual(player.playout, { mode: 'smooth', delayMs: 24, intervalMs: 16.683, worstLateMs: 21 });
    player.setPlayout({ mode: 'immediate' });
    assert.equal(player.playout.mode, 'immediate');
    assert.equal(player.playout.delayMs, 0);
    assert.deepEqual(player.playoutOptions, { mode: 'immediate' });
    assert.deepEqual(worker.sent.at(-1)!.message, { t: 'playout', options: { mode: 'immediate' }, gen: 1 });
    worker.say(stats({ gen: 0, delayMs: 24, intervalMs: 16.683, worstLateMs: 21 })); // was on its way
    assert.deepEqual(player.playout, { mode: 'immediate', delayMs: 0, intervalMs: 0, worstLateMs: 0 });
    worker.say(stats({ gen: 1, delayMs: 0, intervalMs: 16.683, worstLateMs: 7 }));
    assert.deepEqual(player.playout, { mode: 'immediate', delayMs: 0, intervalMs: 16.683, worstLateMs: 7 });
    // A fixed delay is in use before the first frame, as on the page's own player.
    player.setPlayout({ mode: 'smooth', fixedDelayMs: 40 });
    assert.equal(player.playout.delayMs, 40);
  });

  it('starts a new stream with a new pace, and passes on what the stream is told', () => {
    const { worker, player } = setup();
    worker.say(stats({ delayMs: 24, intervalMs: 16.683, worstLateMs: 21, decoded: 50 }));
    player.close();
    assert.deepEqual(player.playout, { mode: 'smooth', delayMs: 0, intervalMs: 0, worstLateMs: 0 });
    assert.equal(player.decoded, 50, 'the counters go on, as on the page\'s own player');
    player.lost();
    assert.deepEqual(worker.kinds(), ['canvas', 'close', 'lost']);
  });

  it('passes on that the player gives input, at most every 100 ms', (t) => {
    const { worker, player } = setup();
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    for (let i = 0; i < 50; i++, now += 4) player.inputActive(); // the input loop's 4 ms for 200 ms
    assert.deepEqual(worker.kinds(), ['canvas', 'active', 'active']);
  });

  it('asks for a key frame when the worker needs one, keeps its error, and ignores what is not a message', () => {
    const { worker, player } = setup();
    let asked = 0;
    player.onNeedKeyframe = () => asked++;
    worker.say({ t: 'keyframe' });
    worker.say({ t: 'error', message: 'EncodingError: no' });
    worker.say({ t: 'frame', header, at: 'soon', width: 1, height: 1, decoded: 99, dropped: 0 });
    worker.say(null);
    assert.equal(asked, 1);
    assert.equal(player.error, 'EncodingError: no');
    assert.equal(player.decoded, 0);
  });

  it('says so when the worker itself stops, and lets go of a worker that is not needed', () => {
    const { worker, player } = setup();
    const reasons: string[] = [];
    player.onFailure = (r) => reasons.push(r);
    worker.onerror?.({ message: 'Failed to fetch the script' });
    assert.deepEqual(reasons, ['Failed to fetch the script']);
    assert.match(player.error, /Failed to fetch the script/);
    player.destroy();
    assert.equal(worker.terminated, true);
  });

  it('has everything the page uses of the player it stands in for', () => {
    // The page's own player on a canvas that draws nothing, to ask what it has.
    const real = new VideoPlayer({ getContext: () => ({}) } as unknown as HTMLCanvasElement);
    const { player } = setup();
    const names = [...Object.keys(real), ...Object.getOwnPropertyNames(VideoPlayer.prototype)].filter((n) => n !== 'constructor');
    assert.ok(names.includes('push') && names.includes('meter') && names.includes('waiting') && names.length >= 15, names.join(' '));
    for (const name of names) assert.ok(name in player, `WorkerVideoPlayer has no "${name}"`);
    for (const name of ['delayMs', 'intervalMs', 'worstLateMs', 'mode']) assert.ok(name in real.playout && name in player.playout, name);
    assert.equal(typeof player.meter.take, typeof real.meter.take);
  });
});

describe('the two sides together, with the page\'s own player in the worker\'s place', () => {
  it('a browser whose worker cannot decode says so on the page (no WebCodecs here)', () => {
    const worker = new FakeWorker();
    const player = new WorkerVideoPlayer(worker, new ArrayBuffer(1), PAGE_ORIGIN);
    const host = new WorkerHost({ post: (m) => worker.say(m), makePlayer: (canvas) => new VideoPlayer(canvas as unknown as OffscreenCanvas), timeOrigin: PAGE_ORIGIN });
    worker.postMessage = (message) => host.handle(structuredClone(message) as ToWorker);
    // The canvas went out before the two were joined: hand the worker one that draws nothing.
    host.handle({ t: 'canvas', canvas: { width: 640, height: 360, getContext: () => ({}) } });
    assert.equal(typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder, 'undefined', 'this test is about a place without WebCodecs');
    player.push(header, h264());
    assert.equal(player.error, 'WebCodecs is not available in this browser');
    host.tick();
    assert.deepEqual(player.meter.take(), emptySample());
  });
});

describe('whether a browser can hand a canvas to a worker', () => {
  class Canvas {
    transferControlToOffscreen(): void {}
  }
  const all = { Worker: class {}, OffscreenCanvas: class {}, HTMLCanvasElement: Canvas };
  it('needs workers, OffscreenCanvas, and a canvas that can be handed over', () => {
    assert.equal(workerPictureSupported(all), true);
    assert.equal(workerPictureSupported({ ...all, Worker: undefined }), false);
    assert.equal(workerPictureSupported({ ...all, OffscreenCanvas: undefined }), false);
    assert.equal(workerPictureSupported({ ...all, HTMLCanvasElement: class {} }), false);
    assert.equal(workerPictureSupported({}), false, 'Node: nothing of it');
  });

  it('tells the worker how the browser names HEVC, and tells the page when HEVC did not decode there', () => {
    const { worker, player } = setup();
    const failed: string[] = [];
    player.onCodecFailed = (codec, reason) => failed.push(`${codec}: ${reason}`);
    player.hevcPrefix = 'hvc1';
    assert.deepEqual(worker.sent.at(-1)!.message, { t: 'hevc', prefix: 'hvc1' });
    assert.equal(player.hevcPrefix, 'hvc1');
    worker.say({ t: 'codec-failed', codec: 'hevc', reason: 'no picture' });
    worker.say({ t: 'codec-failed', codec: 'vp9', reason: 'not ours' });
    assert.deepEqual(failed, ['hevc: no picture']);
  });
});
