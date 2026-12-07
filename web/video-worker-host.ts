// SPDX-License-Identifier: AGPL-3.0-only
//
// The worker's side of `?worker=1`, without the worker: it turns the page's messages into calls on a player and the
// player's news into messages (web/video-worker-protocol.ts). The player is the page's own VideoPlayer, made on the
// canvas the page handed over, so the decoding, the pacing (Playout) and the counting (DisplayMeter) are the same code
// in both modes and cannot drift apart. It is given from outside so that this file runs under a test.

import type { DisplaySample, PlayoutOptions } from '../src/bridge/playout.ts';
import type { VideoHeader } from '../src/bridge/protocol.ts';
import { pushedBytes, type FromWorker, type ToWorker } from './video-worker-protocol.ts';

/** What this needs of a VideoPlayer (web/video-player.ts has all of it). */
export interface HostedPlayer {
  decoded: number;
  dropped: number;
  resyncs: number;
  lastFrameAt: number;
  error: string;
  fitCanvas: boolean;
  onNeedKeyframe: () => void;
  onFrame: (header: VideoHeader) => void;
  onCodecFailed?: (codec: 'hevc', reason: string) => void;
  hevcPrefix?: 'hev1' | 'hvc1';
  readonly playout: { delayMs: number; intervalMs: number; worstLateMs: number };
  readonly meter: { take(): DisplaySample };
  readonly waiting: number;
  setPlayout(options: PlayoutOptions): void;
  setVisible(visible: boolean): void;
  lost(): void;
  inputActive(): void;
  push(header: VideoHeader, data: Uint8Array): void;
  close(): void;
}

export interface HostDeps<C extends { width: number; height: number }> {
  post(message: FromWorker): void;
  makePlayer(canvas: C): HostedPlayer;
  /** performance.timeOrigin of the worker: added to the player's times, which count from when the worker started. */
  timeOrigin: number;
}

export class WorkerHost<C extends { width: number; height: number }> {
  #d: HostDeps<C>;
  #player: HostedPlayer | null = null;
  #gen = 0;
  #errorSent = '';

  constructor(deps: HostDeps<C>) {
    this.#d = deps;
  }

  handle(m: ToWorker): void {
    if (m.t === 'canvas') return this.#start(m.canvas as C);
    const p = this.#player;
    if (!p) return; // nothing to draw on yet: the page sends the canvas first
    if (m.t === 'playout') {
      this.#gen = m.gen;
      p.setPlayout(m.options);
    } else if (m.t === 'push') {
      p.push(m.header, pushedBytes(m));
      this.#reportError(); // a refusal is known at once: do not let it wait for the next tick
    } else if (m.t === 'fit') p.fitCanvas = m.fitCanvas;
    else if (m.t === 'visible') p.setVisible(m.visible);
    else if (m.t === 'lost') p.lost();
    else if (m.t === 'active') p.inputActive();
    else if (m.t === 'close') p.close();
    else if (m.t === 'hevc') p.hevcPrefix = m.prefix;
  }

  /** Send the counters. Call every STATS_EVERY_MS. */
  tick(): void {
    const p = this.#player;
    if (!p) return;
    this.#reportError(); // the decoder reports an error by itself, between two frames
    this.#d.post({
      t: 'stats', sample: p.meter.take(), decoded: p.decoded, dropped: p.dropped, resyncs: p.resyncs, waiting: p.waiting,
      gen: this.#gen, delayMs: p.playout.delayMs, intervalMs: p.playout.intervalMs, worstLateMs: p.playout.worstLateMs,
    });
  }

  #start(canvas: C): void {
    if (this.#player) return; // a canvas is handed over once
    const p = this.#d.makePlayer(canvas);
    this.#player = p;
    p.onNeedKeyframe = () => this.#d.post({ t: 'keyframe' });
    p.onCodecFailed = (codec, reason) => this.#d.post({ t: 'codec-failed', codec, reason });
    p.onFrame = (header) =>
      this.#d.post({ t: 'frame', header, at: this.#d.timeOrigin + p.lastFrameAt, width: canvas.width, height: canvas.height, decoded: p.decoded, dropped: p.dropped });
  }

  #reportError(): void {
    const error = this.#player!.error;
    if (error === this.#errorSent) return;
    this.#errorSent = error;
    if (error) this.#d.post({ t: 'error', message: error });
  }
}
