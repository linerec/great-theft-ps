// SPDX-License-Identifier: AGPL-3.0-only
//
// Draws the frames a bridge sends onto a canvas. Handles PNG (test frames), and H.264 and HEVC Annex B through WebCodecs
// (a real console). HEVC only where the browser decodes it (web/codec-choice.ts decides whether to ask for it); a
// browser that says it can and then decodes nothing (Safari has been known to) is reported with onCodecFailed, and the
// page connects again with H.264.
//
// Decoded frames are not drawn the moment they are ready: they go out on the pace the console made them at, a little
// later than the earliest possible, so that a frame which arrives late does not show as a freeze (see playout.ts).
// That can be switched off (mode 'immediate'), and what the viewer actually saw is counted either way.

import { findSpsCodec } from '../src/bridge/h264.ts';
import { findHevcCodec } from '../src/bridge/hevc.ts';
import { DisplayMeter, Playout, type PlayoutOptions } from '../src/bridge/playout.ts';
import { CODEC, type VideoHeader } from '../src/bridge/protocol.ts';
import type { FrameOutput } from './enhance.ts';
import { frameStampUs } from './player-logic.ts';
import { globalShift, profiles, TurnPredictor, type TurnStats } from './turn-predict.ts';

/** The small grey copy of each shown frame that the camera's motion is measured on (turn prediction only). */
const PROBE_W = 128;
const PROBE_H = 72;
/** The motion is measured while the stick was used this recently: the longest round trip learned, and some. */
const STICK_IN_USE_MS = 600;

/**
 * How far the decoder may fall behind before the stream is cut and started again from a key frame, in ms of stream.
 * That restart is the last resort, because it costs more than what it cures: measured on a real PS5, the key frame
 * comes 0.85 to 0.95 s after it is asked for, and the picture stands still until then. After a stall on the network
 * all the frames that were held up arrive at once, and a decoder works through them in a fraction of the time they
 * cover, so the right answer to a backlog is almost always to let it. (This limit was 6 frames, then half a second:
 * both turned stalls of 0.1 to 0.7 s into freezes of a second.) Only a decoder that cannot keep up at all gets here.
 */
const MAX_BEHIND_MS = 2000;
const MIN_QUEUE = 30;
/** Decoded frames waiting for their turn above this count: the oldest goes (a hidden tab draws nothing). */
const MAX_WAITING = 12;
/** An HEVC decoder that has given back no picture this long after its first key frame does not decode here. */
export const HEVC_FIRST_PICTURE_MS = 3000;

interface Waiting {
  frame: VideoFrame;
  dueAt: number;
  header: VideoHeader | undefined;
}

export class VideoPlayer {
  decoded = 0;
  dropped = 0;
  lastFrameAt = 0;
  /** The size of the last picture shown (as the worker's player has it). 0 until a frame was shown. */
  width = 0;
  height = 0;
  /** Called when `error` changes to a new message: the picture cannot be shown (for now, or in this browser at all). */
  onError: (message: string) => void = () => {};
  #error = '';
  /** Why there is no picture, in the browser's words; '' while all is well. It used to be set and never shown. */
  get error(): string {
    return this.#error;
  }
  set error(message: string) {
    if (message === this.#error) return;
    this.#error = message;
    if (message) this.onError(message);
  }
  /** Give the canvas the size of the decoded picture, so a console's picture is not scaled down before it is shown. */
  fitCanvas = false;
  /** Called when the stream needs a keyframe to continue (start, error, or after dropping frames). */
  onNeedKeyframe: () => void = () => {};
  /** Called for every frame that was drawn, with the header it arrived with. */
  onFrame: (header: VideoHeader) => void = () => {};
  /**
   * HEVC did not decode in this browser: the decoder refused the stream, or gave back no picture within
   * HEVC_FIRST_PICTURE_MS of its first key frame. Called once per stream; nothing more is decoded until close().
   */
  onCodecFailed: (codec: 'hevc', reason: string) => void = () => {};
  /** How this browser names the HEVC decoder for an Annex B stream: 'hev1' (the registration's) or 'hvc1' (codec-choice.ts). */
  hevcPrefix: 'hev1' | 'hvc1' = 'hev1';
  /** When frames are shown. Replace it with setPlayout(). */
  playout = new Playout();
  /** What went on the screen, for the page's readout and the bridge's measurements. */
  readonly meter = new DisplayMeter();

  #canvas: HTMLCanvasElement | OffscreenCanvas;
  #ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  #decoder: VideoDecoder | null = null;
  #codec = '';
  #waitKey = true;
  #busy = false;
  #pending = new Map<number, { header: VideoHeader; at: number }>();
  /** Times the decoder fell so far behind that the stream had to restart from a key frame. Several in a row mean this device cannot decode this quality in time. */
  resyncs = 0;
  #playoutOptions: PlayoutOptions = {};
  #waiting: Waiting[] = [];
  #raf = 0;
  /** How far apart the screen's refreshes are, learned from the animation callbacks, in ms. */
  #refreshMs = 16.7;
  #lastTick = 0;
  /** When the last picture went on the canvas (performance.now()). */
  #lastDrawAt = -Infinity;
  /**
   * Camera turn prediction (an experiment, off unless asked for: setTurnPrediction). While it is on, the frame on the
   * screen is kept, and redrawn every refresh moved by the part of the turn the console was asked for but has not shown
   * yet (web/turn-predict.ts).
   */
  #turn: TurnPredictor | null = null;
  #current: VideoFrame | null = null;
  #probe: { ctx: OffscreenCanvasRenderingContext2D; cols: Float32Array | null; rows: Float32Array | null } | null = null;
  #warpRaf = 0;
  #drawnOffset = { x: 0, y: 0 };
  /** The last time the right stick was off centre. */
  #stickAt = -Infinity;
  #visible = true;
  /** Where frames go instead of the canvas while a picture enhancement is on (web/enhance.ts); null the rest of the time. */
  #output: FrameOutput | null = null;
  /** The last time stamp given to the decoder: each frame gets one of its own (see frameStampUs). */
  #lastStampUs = -1;
  /** HEVC on this stream: has a picture come out yet, has it been given up, and the wait for the first picture. */
  #hevc: { seen: boolean; failed: boolean; timer: ReturnType<typeof setTimeout> | null } = { seen: false, failed: false, timer: null };

  /** The canvas is the page's, or one a page handed to a worker (web/video-worker.ts runs this same class there). */
  constructor(canvas: HTMLCanvasElement | OffscreenCanvas) {
    this.#canvas = canvas;
    // The picture covers the whole canvas and nothing shows through it: saying so spares the browser the blending.
    // `desynchronized` is the browser's low-latency canvas: where the system allows it (Chrome on Windows, Android and
    // ChromeOS) what is drawn goes to the screen without waiting for the page's next composited frame, up to a refresh
    // sooner. Where it is not allowed the browser ignores it.
    this.#ctx = canvas.getContext('2d', { alpha: false, desynchronized: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  }

  /** Change how frames are paced. Takes effect at once; what is waiting is shown on the next refresh. */
  setPlayout(options: PlayoutOptions): void {
    this.#playoutOptions = options;
    this.playout = new Playout(options);
  }

  get playoutOptions(): PlayoutOptions {
    return this.#playoutOptions;
  }

  /** Turn the camera turn prediction on or off. Off by default; only the page's own player has it, not the worker's. */
  setTurnPrediction(on: boolean, predictor?: TurnPredictor): void {
    if (on === (this.#turn !== null)) return;
    this.#turn = on ? (predictor ?? new TurnPredictor()) : null;
    this.#probe = null;
    this.#current?.close();
    this.#current = null;
    if (this.#warpRaf) cancelAnimationFrame(this.#warpRaf);
    this.#warpRaf = 0;
  }

  /**
   * Send the frames to an enhancement's own element instead of this canvas (a test switch: web/enhance.ts), or back
   * with null. The turn prediction does not move a picture drawn there.
   */
  setOutput(output: FrameOutput | null): void {
    this.#output = output;
  }

  get output(): FrameOutput | null {
    return this.#output;
  }

  /** What the prediction learned so far (null while it is off). */
  get turnStats(): TurnStats | null {
    return this.#turn?.stats() ?? null;
  }

  /** The right stick as it went to the console (-1..1, y down): what the prediction learns from. */
  turnInput(x: number, y: number): void {
    if (!this.#turn) return;
    const now = performance.now();
    if (Math.abs(x) > 1e-3 || Math.abs(y) > 1e-3) this.#stickAt = now;
    this.#turn.input(now, x, y);
  }

  /** The player is giving input now: the pacing holds frames back only by what the last seconds needed (Playout.active). */
  inputActive(): void {
    this.playout.active(performance.now());
  }

  /**
   * Tell the player whether anybody can see the picture. A browser stops a hidden tab from drawing and may hold all of
   * its work back for seconds at a time; frames decoded or counted then are wasted work and false alarms. While
   * hidden nothing is decoded; on coming back the stream continues from a fresh key frame, paced afresh.
   */
  setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    // A hidden tab decodes nothing: the wait for HEVC's first picture starts again at the next key frame.
    if (this.#hevc.timer) clearTimeout(this.#hevc.timer);
    this.#hevc.timer = null;
    for (const w of this.#waiting.splice(0)) w.frame.close();
    this.#waitKey = true;
    this.playout = new Playout(this.#playoutOptions);
    this.meter.pause();
    if (visible) this.onNeedKeyframe();
  }

  /**
   * A picture never came (given up on the data channel, or lost when the way to the bridge changed). Every frame up to
   * the next key frame builds on it, so none is decoded until that key frame, which is asked for.
   */
  lost(): void {
    this.#waitKey = true;
    this.onNeedKeyframe();
  }

  /** How far apart the screen's refreshes are, ms, as learned from the animation callbacks (16.7 until learned). */
  get refreshMs(): number {
    return this.#refreshMs;
  }

  /** Decoded frames waiting for their turn. */
  get waiting(): number {
    return this.#waiting.length;
  }

  push(header: VideoHeader, data: Uint8Array): void {
    if (!this.#visible && header.codec !== CODEC.PNG) return; // nobody is looking: see setVisible()
    if (header.codec === CODEC.PNG) void this.#png(header, data);
    else if (header.codec === CODEC.H264 || header.codec === CODEC.HEVC) this.#decode(header, data);
    else this.error = `unsupported codec ${header.codec}: request H.264 for a browser`;
  }

  close(): void {
    try {
      this.#decoder?.close();
    } catch {
      /* already closed */
    }
    this.#decoder = null;
    this.#codec = '';
    this.#waitKey = true;
    this.#pending.clear();
    this.#lastStampUs = -1;
    this.#lastDrawAt = -Infinity;
    if (this.#hevc.timer) clearTimeout(this.#hevc.timer);
    this.#hevc = { seen: false, failed: false, timer: null };
    for (const w of this.#waiting.splice(0)) w.frame.close();
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#raf = 0;
    this.#current?.close();
    this.#current = null;
    if (this.#probe) this.#probe.cols = this.#probe.rows = null; // a new stream: no motion from the old picture to it
    this.playout = new Playout(this.#playoutOptions); // a new stream has its own pace
    this.meter.pause();
  }

  async #png(header: VideoHeader, data: Uint8Array): Promise<void> {
    if (this.#busy) {
      this.dropped++;
      return;
    }
    this.#busy = true;
    try {
      const bitmap = await createImageBitmap(new Blob([data], { type: 'image/png' }));
      this.width = bitmap.width;
      this.height = bitmap.height;
      // The same as a decoded frame (see #show): the canvas takes the picture's size, and what went on the screen is
      // counted. A pretend console sends these, and the readout and the browser checks showed nothing for them.
      if (this.fitCanvas && (this.#canvas.width !== bitmap.width || this.#canvas.height !== bitmap.height)) {
        this.#canvas.width = bitmap.width;
        this.#canvas.height = bitmap.height;
      }
      if (this.#output) this.#output.draw(bitmap);
      else {
        this.#ctx.drawImage(bitmap, 0, 0, this.#canvas.width, this.#canvas.height);
        bitmap.close();
      }
      const now = performance.now();
      this.#lastDrawAt = now;
      this.meter.shown(now, this.playout.intervalMs);
      this.#drawn(header);
    } catch (e) {
      this.error = String(e);
    } finally {
      this.#busy = false;
    }
  }

  #drawn(header: VideoHeader): void {
    this.decoded++;
    this.lastFrameAt = performance.now();
    this.onFrame(header);
  }

  /** Put a decoded frame on the canvas. */
  #show(w: Waiting, now: number): void {
    const frame = w.frame;
    this.width = frame.displayWidth;
    this.height = frame.displayHeight;
    if (this.fitCanvas && (this.#canvas.width !== frame.displayWidth || this.#canvas.height !== frame.displayHeight)) {
      this.#canvas.width = frame.displayWidth;
      this.#canvas.height = frame.displayHeight;
    }
    if (this.#output) this.#output.draw(frame);
    else if (this.#turn) this.#showTurned(frame, now);
    else {
      this.#ctx.drawImage(frame, 0, 0, this.#canvas.width, this.#canvas.height);
      frame.close();
    }
    this.#lastDrawAt = now;
    this.meter.shown(now, this.playout.intervalMs);
    if (w.header) this.#drawn(w.header);
  }

  /** A frame with the turn prediction on: measure how far the picture moved, keep the frame, draw it moved. */
  #showTurned(frame: VideoFrame, now: number): void {
    const turn = this.#turn!;
    if (!this.#probe && typeof OffscreenCanvas !== 'undefined') {
      const ctx = new OffscreenCanvas(PROBE_W, PROBE_H).getContext('2d', { willReadFrequently: true });
      if (ctx) this.#probe = { ctx, cols: null, rows: null };
    }
    const probe = this.#probe;
    // Reading the picture back costs the drawing thread a wait for the graphics card: on a real PS5 stream, measuring
    // every frame made 37 frames in 30 s come out together (one of them skipped) where there were 4. The motion only
    // teaches something while the stick is in use (the predictor ignores the rest), so it is only measured then.
    const stickInUse = now - this.#stickAt < STICK_IN_USE_MS;
    if (probe && !stickInUse) probe.cols = probe.rows = null; // the next measurement starts from a fresh frame
    if (probe && stickInUse) {
      probe.ctx.drawImage(frame, 0, 0, PROBE_W, PROBE_H);
      const p = profiles(probe.ctx.getImageData(0, 0, PROBE_W, PROBE_H).data, PROBE_W, PROBE_H);
      if (probe.cols && probe.rows) {
        const sx = globalShift(probe.cols, p.cols, PROBE_W / 5);
        const sy = globalShift(probe.rows, p.rows, PROBE_H / 5);
        // A sky or a floor gives the rows little to hold on to: up and down is then taken as still, not as noise.
        turn.observe(now, sx.shift / PROBE_W, sy.confidence >= 0.3 ? sy.shift / PROBE_H : 0, sx.confidence);
      } else turn.frameShown(now);
      probe.cols = p.cols;
      probe.rows = p.rows;
    } else turn.frameShown(now);
    this.#current?.close();
    this.#current = frame;
    this.#drawTurned(now);
    if (!this.#warpRaf) this.#warpRaf = requestAnimationFrame(this.#warp);
  }

  /** The kept frame, moved by the turn not shown yet. The strip it uncovers is filled with its own edge, stretched. */
  #drawTurned(now: number): void {
    const frame = this.#current;
    if (!frame || !this.#turn) return;
    const o = this.#turn.offset(now);
    const W = this.#canvas.width;
    const H = this.#canvas.height;
    const fw = frame.displayWidth;
    const fh = frame.displayHeight;
    const dx = Math.round(o.x * W);
    const dy = Math.round(o.y * H);
    const ctx = this.#ctx;
    ctx.drawImage(frame, dx, dy, W, H);
    if (dx > 0) ctx.drawImage(frame, 0, 0, 1, fh, 0, dy, dx, H);
    if (dx < 0) ctx.drawImage(frame, fw - 1, 0, 1, fh, W + dx, dy, -dx, H);
    if (dy > 0) ctx.drawImage(frame, 0, 0, fw, 1, 0, 0, W, dy);
    if (dy < 0) ctx.drawImage(frame, 0, fh - 1, fw, 1, 0, H + dy, W, -dy);
    this.#drawnOffset = { x: dx, y: dy };
  }

  /** Every refresh while the prediction is on: the turn goes on between frames, so the picture moves with it. */
  #warp = (): void => {
    this.#warpRaf = 0;
    if (!this.#turn || !this.#current) return;
    const o = this.#turn.offset(performance.now());
    const W = this.#canvas.width;
    const H = this.#canvas.height;
    if (Math.round(o.x * W) !== this.#drawnOffset.x || Math.round(o.y * H) !== this.#drawnOffset.y) this.#drawTurned(performance.now());
    this.#warpRaf = requestAnimationFrame(this.#warp);
  };

  /** A decoded frame is ready: decide when it goes out. */
  #ready(frame: VideoFrame, header: VideoHeader | undefined): void {
    const now = performance.now();
    const decision = this.playout.schedule(header?.frameId ?? 0, now);
    this.meter.arrived(decision);
    const w: Waiting = { frame, dueAt: decision.dueAt, header };
    // Due now, and nothing drawn yet in this refresh: whatever was still waiting is older and is not shown any more.
    // After a stall the held-up frames come out of the decoder in a burst, all due at once: drawn one after the other
    // only the last of them reached the screen, and every one was counted as shown. The rest of such a burst waits for
    // the next refresh, where the newest goes out and the others are counted as skipped.
    if (decision.dueAt <= now + 0.5 && now - this.#lastDrawAt >= this.#refreshMs / 2) {
      this.#skip(this.#waiting.splice(0));
      this.#show(w, now);
      return;
    }
    this.#waiting.push(w);
    if (this.#waiting.length > MAX_WAITING) this.#skip(this.#waiting.splice(0, this.#waiting.length - MAX_WAITING));
    if (!this.#raf) this.#raf = requestAnimationFrame(this.#tick);
  }

  #skip(list: Waiting[]): void {
    for (const w of list) w.frame.close();
    if (list.length) this.meter.skipped(list.length);
  }

  /** Once per screen refresh: show the newest frame whose time has come. */
  #tick = (now: number): void => {
    this.#raf = 0;
    if (this.#lastTick > 0) {
      const d = now - this.#lastTick;
      if (d > 3 && d < 50) this.#refreshMs += (d - this.#refreshMs) * 0.1;
    }
    this.#lastTick = now;
    // A frame due before the middle of the coming refresh goes out with this one.
    const horizon = now + this.#refreshMs / 2;
    let due = 0;
    while (due < this.#waiting.length && this.#waiting[due]!.dueAt <= horizon) due++;
    if (due > 0) {
      const ready = this.#waiting.splice(0, due);
      const newest = ready.pop()!;
      this.#skip(ready);
      // What the screen saw is counted by the clock as the picture goes out, not by the time the browser gives this
      // callback: when the page's thread was busy that stays evenly spaced, and every standstill went uncounted.
      this.#show(newest, performance.now());
    }
    if (this.#waiting.length) this.#raf = requestAnimationFrame(this.#tick);
    else this.#lastTick = 0;
  };

  #configure(codec: string): void {
    this.close();
    this.#codec = codec;
    const decoder = new VideoDecoder({
      output: (frame) => {
        const sent = this.#pending.get(frame.timestamp);
        this.#pending.delete(frame.timestamp);
        this.#hevc.seen = true;
        if (sent) this.meter.decoded(performance.now() - sent.at, decoder.decodeQueueSize);
        this.#ready(frame, sent?.header);
      },
      error: (e) => {
        this.error = String(e);
        if (this.#isHevc(codec) && !this.#hevc.seen) return this.#hevcFailed(String(e));
        this.#decoder = null;
        this.#codec = '';
        this.#waitKey = true;
        this.onNeedKeyframe();
      },
    });
    try {
      decoder.configure({ codec, optimizeForLatency: true });
    } catch (e) {
      // A codec string this browser does not take: said in words, and nothing is decoded (the caller asks for a key frame,
      // and the next one tries again).
      this.error = String(e);
      if (this.#isHevc(codec)) this.#hevcFailed(String(e));
      return;
    }
    this.#decoder = decoder;
    this.#waitKey = true;
  }

  #isHevc(codec: string): boolean {
    return codec.startsWith('hev1.') || codec.startsWith('hvc1.');
  }

  /** HEVC does not work here: said once, and nothing more is decoded on this stream. */
  #hevcFailed(reason: string): void {
    if (this.#hevc.failed) return;
    this.#hevc.failed = true;
    if (this.#hevc.timer) clearTimeout(this.#hevc.timer);
    this.#hevc.timer = null;
    try {
      this.#decoder?.close();
    } catch {
      /* already closed */
    }
    this.#decoder = null;
    this.onCodecFailed('hevc', reason);
  }

  #decode(header: VideoHeader, data: Uint8Array): void {
    if (typeof VideoDecoder === 'undefined') {
      this.error = 'WebCodecs is not available in this browser';
      return;
    }
    const hevc = header.codec === CODEC.HEVC;
    if (hevc && this.#hevc.failed) {
      this.dropped++;
      return;
    }
    if (header.key) {
      const codec = hevc ? findHevcCodec(data, this.hevcPrefix) : findSpsCodec(data);
      if (codec && (codec !== this.#codec || !this.#decoder)) this.#configure(codec);
      if (hevc && this.#decoder && !this.#hevc.seen && !this.#hevc.timer) {
        this.#hevc.timer = setTimeout(() => {
          this.#hevc.timer = null;
          if (!this.#hevc.seen) this.#hevcFailed(`no picture came out of the HEVC decoder in ${HEVC_FIRST_PICTURE_MS / 1000} s`);
        }, HEVC_FIRST_PICTURE_MS);
      }
    }
    if (this.#hevc.failed) return;
    if (!this.#decoder) {
      this.dropped++;
      this.onNeedKeyframe();
      return;
    }
    if (this.#waitKey && !header.key) {
      this.dropped++;
      return;
    }
    const interval = this.playout.intervalMs || 1000 / 30;
    if (this.#decoder.decodeQueueSize > Math.max(MIN_QUEUE, MAX_BEHIND_MS / interval) && !header.key) {
      this.dropped++;
      this.resyncs++;
      this.meter.resync();
      this.playout = new Playout(this.#playoutOptions); // what follows the key frame is paced afresh
      this.#waitKey = true;
      this.onNeedKeyframe();
      return;
    }
    if (header.key) this.#waitKey = false;
    const timestamp = (this.#lastStampUs = frameStampUs(this.#lastStampUs, header.ptsMs));
    this.#pending.set(timestamp, { header, at: performance.now() });
    if (this.#pending.size > 64) this.#pending.delete(this.#pending.keys().next().value as number);
    try {
      this.#decoder.decode(new EncodedVideoChunk({ type: header.key ? 'key' : 'delta', timestamp, data }));
    } catch (e) {
      // The decoder refused the frame outright (closed under us, or data it will not take). Thrown on, this ended the
      // handling of the message it came in; instead the decoder is made again from the next key frame.
      this.error = String(e);
      this.#pending.delete(timestamp);
      this.#decoder = null;
      this.#codec = '';
      this.#waitKey = true;
      this.onNeedKeyframe();
    }
  }
}
