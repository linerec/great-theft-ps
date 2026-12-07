// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PlayoutOptions } from '../src/bridge/playout.ts';
import { CODEC, type VideoHeader } from '../src/bridge/protocol.ts';
import { WorkerHost, type HostedPlayer } from '../web/video-worker-host.ts';
import { emptySample, pushMessage, type FromWorker } from '../web/video-worker-protocol.ts';

const header: VideoHeader = { codec: CODEC.H264, key: false, frameId: 41, inputSeq: 9, ptsMs: 683 };

/** A player that only writes down what it was told. */
class FakePlayer implements HostedPlayer {
  decoded = 0;
  dropped = 0;
  resyncs = 0;
  lastFrameAt = 0;
  error = '';
  fitCanvas = false;
  onNeedKeyframe: () => void = () => {};
  onFrame: (header: VideoHeader) => void = () => {};
  onCodecFailed?: (codec: 'hevc', reason: string) => void;
  hevcPrefix?: 'hev1' | 'hvc1';
  playout = { delayMs: 0, intervalMs: 0, worstLateMs: 0 };
  window = emptySample();
  meter = {
    take: () => {
      const w = this.window;
      this.window = emptySample();
      return w;
    },
  };
  waiting = 0;
  calls: string[] = [];
  pushed: Array<{ header: VideoHeader; bytes: number[] }> = [];
  setPlayout(options: PlayoutOptions): void {
    this.calls.push(`playout ${JSON.stringify(options)}`);
  }
  setVisible(visible: boolean): void {
    this.calls.push(`visible ${visible}`);
  }
  lost(): void {
    this.calls.push('lost');
  }
  inputActive(): void {
    this.calls.push('active');
  }
  push(h: VideoHeader, data: Uint8Array): void {
    this.pushed.push({ header: h, bytes: [...data] });
  }
  close(): void {
    this.calls.push('close');
  }
}

function setup(): { host: WorkerHost<{ width: number; height: number }>; posted: FromWorker[]; players: FakePlayer[]; canvas: { width: number; height: number } } {
  const posted: FromWorker[] = [];
  const players: FakePlayer[] = [];
  const host = new WorkerHost<{ width: number; height: number }>({
    post: (m) => posted.push(m),
    makePlayer: () => {
      const p = new FakePlayer();
      players.push(p);
      return p;
    },
    timeOrigin: 1_800_000_000_000,
  });
  return { host, posted, players, canvas: { width: 640, height: 360 } };
}

describe('the picture worker\'s side (WorkerHost)', () => {
  it('makes one player, on the canvas it is handed, and acts on nothing before that', () => {
    const { host, posted, players, canvas } = setup();
    host.handle(pushMessage(header, Uint8Array.from([1, 2])).message);
    host.handle({ t: 'lost' });
    host.tick();
    assert.equal(players.length, 0);
    assert.deepEqual(posted, []);
    host.handle({ t: 'canvas', canvas });
    host.handle({ t: 'canvas', canvas });
    assert.equal(players.length, 1, 'a second canvas does not make a second player');
  });

  it('hands the player each frame with the bytes the page sent, and what the page tells it', () => {
    const { host, players, canvas } = setup();
    host.handle({ t: 'canvas', canvas });
    const p = players[0]!;
    const whole = Uint8Array.from([9, 9, 9, 0, 0, 1, 0x65, 0x88]);
    host.handle(pushMessage(header, whole.subarray(3)).message);
    assert.deepEqual(p.pushed, [{ header, bytes: [0, 0, 1, 0x65, 0x88] }]);
    host.handle({ t: 'fit', fitCanvas: true });
    host.handle({ t: 'playout', options: { mode: 'immediate' }, gen: 2 });
    host.handle({ t: 'visible', visible: false });
    host.handle({ t: 'lost' });
    host.handle({ t: 'active' });
    host.handle({ t: 'close' });
    assert.equal(p.fitCanvas, true);
    assert.deepEqual(p.calls, ['playout {"mode":"immediate"}', 'visible false', 'lost', 'active', 'close']);
  });

  it('tells the page of every frame drawn: when (on a clock the page shares), the size it was drawn at, the counters', () => {
    const { host, posted, players, canvas } = setup();
    host.handle({ t: 'canvas', canvas });
    const p = players[0]!;
    // As VideoPlayer does it: the canvas takes the picture's size, the counters move, then onFrame.
    canvas.width = 1920;
    canvas.height = 1080;
    p.decoded = 5;
    p.dropped = 1;
    p.lastFrameAt = 2500.25;
    p.onFrame(header);
    assert.deepEqual(posted, [{ t: 'frame', header, at: 1_800_000_002_500.25, width: 1920, height: 1080, decoded: 5, dropped: 1 }]);
    p.onNeedKeyframe();
    assert.deepEqual(posted[1], { t: 'keyframe' });
  });

  it('sends the counters on each tick: the meter\'s window since the last one, and the pacing with the number of its change', () => {
    const { host, posted, players, canvas } = setup();
    host.handle({ t: 'canvas', canvas });
    const p = players[0]!;
    host.handle({ t: 'playout', options: {}, gen: 4 });
    p.window = { ...emptySample(), shown: 15, hitches: 1, gapMaxMs: 50 };
    p.decoded = 15;
    p.resyncs = 1;
    p.waiting = 2;
    p.playout = { delayMs: 21, intervalMs: 16.683, worstLateMs: 18 };
    host.tick();
    assert.deepEqual(posted, [{ t: 'stats', sample: { ...emptySample(), shown: 15, hitches: 1, gapMaxMs: 50 }, decoded: 15, dropped: 0, resyncs: 1, waiting: 2, gen: 4, delayMs: 21, intervalMs: 16.683, worstLateMs: 18 }]);
    host.tick();
    assert.deepEqual((posted[1] as { sample: unknown }).sample, emptySample(), 'the window was taken: the next one starts empty');
  });

  it('reports an error once when it appears: at once after the frame that caused it, or on the next tick', () => {
    const { host, posted, players, canvas } = setup();
    host.handle({ t: 'canvas', canvas });
    const p = players[0]!;
    p.push = () => {
      p.error = 'unsupported codec 2: request H.264 for a browser';
    };
    host.handle(pushMessage({ ...header, codec: CODEC.HEVC }, Uint8Array.from([1])).message);
    assert.deepEqual(posted, [{ t: 'error', message: 'unsupported codec 2: request H.264 for a browser' }]);
    host.handle(pushMessage({ ...header, codec: CODEC.HEVC }, Uint8Array.from([1])).message);
    assert.equal(posted.length, 1, 'the same error is not sent again with every frame');
    p.push = () => {};
    p.error = 'EncodingError: the decoder gave up'; // by itself, between two frames
    host.tick();
    assert.deepEqual(posted.filter((m) => m.t === 'error').map((m) => (m as { message: string }).message), ['unsupported codec 2: request H.264 for a browser', 'EncodingError: the decoder gave up']);
  });

  it('passes how the browser names HEVC to the player, and says when HEVC did not decode', () => {
    const { host, posted, players, canvas } = setup();
    host.handle({ t: 'canvas', canvas });
    host.handle({ t: 'hevc', prefix: 'hvc1' });
    assert.equal(players[0]!.hevcPrefix, 'hvc1');
    players[0]!.onCodecFailed!('hevc', 'refused');
    assert.deepEqual(posted.at(-1), { t: 'codec-failed', codec: 'hevc', reason: 'refused' });
  });
});
