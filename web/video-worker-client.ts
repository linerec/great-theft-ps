// SPDX-License-Identifier: AGPL-3.0-only
//
// The page's side of `?worker=1`: looks like a VideoPlayer to the rest of the page (the same fields and methods, as far
// as tester.ts and player-ui.ts use them), and does nothing itself but hand each frame to the worker that decodes and
// draws (web/video-worker.ts) and keep the numbers the worker sends back. So a page whose thread is busy holds a frame
// back only on its way through, not for the decoding, the waiting for its turn and the drawing as well.
//
// What is different from the player on the page: nothing here happens at once. A frame that is refused, a key frame
// that is needed and the counters are known a moment later (the counters up to a quarter of a second later), and the
// picture is on another canvas than the one the practice games draw on (see `overlay` in tester.ts).

import { Playout, type DisplaySample, type PlayoutOptions } from '../src/bridge/playout.ts';
import { CODEC, type VideoHeader } from '../src/bridge/protocol.ts';
import { emptySample, mergeSamples, pushMessage, readFromWorker, type PlayoutView, type ToWorker } from './video-worker-protocol.ts';

/** What this needs of a Worker: a test hands in something that only remembers what it was sent. */
export interface WorkerLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: { message?: string }) => void) | null;
  terminate(): void;
}

/** Can this browser hand a canvas to a worker at all? (Whether the worker can then decode is only known in the worker.) */
export function workerPictureSupported(scope: { Worker?: unknown; OffscreenCanvas?: unknown; HTMLCanvasElement?: { prototype: object } } = globalThis): boolean {
  return typeof scope.Worker === 'function' && typeof scope.OffscreenCanvas === 'function' && !!scope.HTMLCanvasElement && 'transferControlToOffscreen' in scope.HTMLCanvasElement.prototype;
}

const viewOf = (options: PlayoutOptions): PlayoutView => {
  // What a player that has seen no frame yet says with these options (a fixed delay is in use from the start).
  const fresh = new Playout(options);
  return { mode: fresh.mode, delayMs: fresh.delayMs, intervalMs: fresh.intervalMs, worstLateMs: fresh.worstLateMs };
};

export class WorkerVideoPlayer {
  decoded = 0;
  dropped = 0;
  /** When the last frame was drawn, on the page's clock (the worker's time, carried over). */
  lastFrameAt = 0;
  /** As on the page's player: called when `error` changes to a new message. */
  onError: (message: string) => void = () => {};
  #error = '';
  get error(): string {
    return this.#error;
  }
  set error(message: string) {
    if (message === this.#error) return;
    this.#error = message;
    if (message) this.onError(message);
  }
  resyncs = 0;
  /** The size of the canvas as the worker last drew on it: the picture's, with `fitCanvas`. 0 until a frame was drawn. */
  width = 0;
  height = 0;
  onNeedKeyframe: () => void = () => {};
  onFrame: (header: VideoHeader) => void = () => {};
  /** As on the page's player: HEVC does not decode in this browser (told by the worker). */
  onCodecFailed: (codec: 'hevc', reason: string) => void = () => {};
  #hevcPrefix: 'hev1' | 'hvc1' = 'hev1';
  get hevcPrefix(): 'hev1' | 'hvc1' {
    return this.#hevcPrefix;
  }
  set hevcPrefix(prefix: 'hev1' | 'hvc1') {
    this.#hevcPrefix = prefix;
    this.#post({ t: 'hevc', prefix });
  }
  /** The worker itself stopped (its script did not load, or something in it was not caught): no picture will come. */
  onFailure: (reason: string) => void = () => {};
  /** The pacing as the worker last reported it. Replaced, never changed, as on the page's player. */
  playout: PlayoutView = viewOf({});
  /** What went on the screen since it was last asked: the worker's windows, joined. */
  readonly meter = {
    take: (): DisplaySample => {
      const w = this.#window;
      this.#window = emptySample();
      return w;
    },
  };

  #worker: WorkerLike;
  #timeOrigin: number;
  #window = emptySample();
  #options: PlayoutOptions = {};
  #gen = 0;
  #waiting = 0;
  #fit = false;
  #visible = true;

  /** `canvas` is what `transferControlToOffscreen()` gave: it is the worker's after this. `timeOrigin` is the page's performance.timeOrigin. */
  constructor(worker: WorkerLike, canvas: Transferable, timeOrigin: number = performance.timeOrigin) {
    this.#worker = worker;
    this.#timeOrigin = timeOrigin;
    worker.onmessage = (e) => this.#received(e.data);
    worker.onerror = (e) => {
      this.error = `picture worker: ${e.message ?? 'stopped'}`;
      this.onFailure(e.message ?? '');
    };
    this.#post({ t: 'canvas', canvas }, [canvas]);
  }

  get fitCanvas(): boolean {
    return this.#fit;
  }
  set fitCanvas(fit: boolean) {
    this.#fit = fit;
    this.#post({ t: 'fit', fitCanvas: fit });
  }

  setPlayout(options: PlayoutOptions): void {
    this.#options = options;
    this.#gen++;
    this.playout = viewOf(options);
    this.#post({ t: 'playout', options, gen: this.#gen });
  }

  get playoutOptions(): PlayoutOptions {
    return this.#options;
  }

  setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    this.#post({ t: 'visible', visible });
  }

  lost(): void {
    this.#post({ t: 'lost' });
  }

  /**
   * The camera turn prediction is not in the worker: it redraws the kept frame on every refresh and reads it back to
   * measure the motion, on the thread that draws. These stand in so that the page can treat both players alike; the
   * switch on the page is greyed out with this player.
   */
  setTurnPrediction(_on: boolean): void {}
  get turnStats(): null {
    return null;
  }
  turnInput(_x: number, _y: number): void {}
  /** Picture enhancement (web/enhance.ts) is not in the worker either: it draws on an element of the page. */
  setOutput(_output: null): void {}
  get output(): null {
    return null;
  }

  #activeSentAt = -Infinity;
  /**
   * The player is giving input. The page's input loop says so up to 250 times a second; the pacing only needs to know
   * within a few frames (it holds on for a second, ACTIVE_HOLD_MS), so at most every 100 ms goes to the worker.
   */
  inputActive(): void {
    const now = performance.now();
    if (now - this.#activeSentAt < 100) return;
    this.#activeSentAt = now;
    this.#post({ t: 'active' });
  }

  get waiting(): number {
    return this.#waiting;
  }

  /** The worker learns the screen's refresh for itself and does not report it: a 60 Hz screen is assumed here (the sound's delay is all it is used for). */
  get refreshMs(): number {
    return 1000 / 60;
  }

  push(header: VideoHeader, data: Uint8Array): void {
    // The player in the worker has this rule too (VideoPlayer.push); here it saves handing megabytes to a tab nobody sees.
    if (!this.#visible && header.codec !== CODEC.PNG) return;
    const { message, transfer } = pushMessage(header, data);
    this.#post(message, transfer);
  }

  close(): void {
    this.playout = viewOf(this.#options); // a new stream has its own pace
    this.#post({ t: 'close' });
  }

  /** For a player that is not needed any more (the page's own lives as long as the page). */
  destroy(): void {
    this.#worker.onmessage = null;
    this.#worker.terminate();
  }

  #post(message: ToWorker, transfer: Transferable[] = []): void {
    this.#worker.postMessage(message, transfer);
  }

  #received(data: unknown): void {
    const m = readFromWorker(data);
    if (!m) return;
    if (m.t === 'keyframe') this.onNeedKeyframe();
    else if (m.t === 'codec-failed') this.onCodecFailed(m.codec, m.reason);
    else if (m.t === 'error') this.error = m.message;
    else if (m.t === 'frame') {
      this.decoded = m.decoded;
      this.dropped = m.dropped;
      this.lastFrameAt = m.at - this.#timeOrigin;
      this.width = m.width;
      this.height = m.height;
      this.onFrame(m.header);
    } else {
      this.decoded = m.decoded;
      this.dropped = m.dropped;
      this.resyncs = m.resyncs;
      this.#waiting = m.waiting;
      this.#window = mergeSamples(this.#window, m.sample);
      // Numbers of the pacing before the last change would show a delay under "lowest delay" until the next ones came.
      if (m.gen === this.#gen) this.playout = { mode: this.playout.mode, delayMs: m.delayMs, intervalMs: m.intervalMs, worstLateMs: m.worstLateMs };
    }
  }
}
