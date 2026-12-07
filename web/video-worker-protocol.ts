// SPDX-License-Identifier: AGPL-3.0-only
//
// What the page and the picture worker say to each other (`?worker=1`: web/video-worker.ts decodes and draws, the page's
// thread only hands the frames on; web/video-worker-client.ts is the page's side). No DOM and no worker here, so that
// both ends can be tested without a browser.
//
// The page sends the canvas once, then every encoded frame with its bytes handed over (not copied), and the few things
// the player is told (how to pace, hidden tab, a lost picture, a new stream). The worker answers with one small message
// for every frame it drew and, a few times a second, the counters the page shows and reports to the bridge.

import type { DisplaySample, PlayoutMode, PlayoutOptions } from '../src/bridge/playout.ts';
import type { VideoHeader } from '../src/bridge/protocol.ts';

/** How often the worker sends its counters, in ms. The page reads them once a second, so a few times a second is enough. */
export const STATS_EVERY_MS = 250;

export type ToWorker =
  /** Once, first: the canvas to draw on (handed over). Whatever comes before it is not acted on. */
  | { t: 'canvas'; canvas: unknown }
  /** One encoded frame. `buffer` is handed over; the frame is `length` bytes from `offset`. */
  | { t: 'push'; header: VideoHeader; buffer: ArrayBuffer; offset: number; length: number }
  /** How frames are paced from now on. `gen` counts the changes, so that numbers of the pacing before are not taken for the new one's. */
  | { t: 'playout'; options: PlayoutOptions; gen: number }
  /** Whether the canvas takes the size of the decoded picture (VideoPlayer.fitCanvas). */
  | { t: 'fit'; fitCanvas: boolean }
  | { t: 'visible'; visible: boolean }
  /** A picture never came: wait for a key frame (VideoPlayer.lost). */
  | { t: 'lost' }
  /** The player is giving input (VideoPlayer.inputActive), on the worker's clock as it arrives. */
  | { t: 'active' }
  /** A new stream begins (VideoPlayer.close): the decoder and the pace start afresh, the counters go on. */
  | { t: 'close' }
  /** How this browser names the HEVC decoder (VideoPlayer.hevcPrefix). */
  | { t: 'hevc'; prefix: 'hev1' | 'hvc1' };

/** The pacing as the page shows it: what tester.ts reads from `player.playout`. */
export interface PlayoutView {
  mode: PlayoutMode;
  delayMs: number;
  intervalMs: number;
  worstLateMs: number;
}

export interface WorkerStats {
  t: 'stats';
  /** What went on the screen since the last one of these (a DisplayMeter window). */
  sample: DisplaySample;
  decoded: number;
  dropped: number;
  resyncs: number;
  waiting: number;
  /** The pacing these numbers are of (see ToWorker 'playout'). */
  gen: number;
  delayMs: number;
  intervalMs: number;
  worstLateMs: number;
}

export type FromWorker =
  /**
   * A frame was drawn. `at` is when, in ms since 1970 (a worker's clock starts when the worker does, so its own
   * performance.now() means nothing to the page). `width` and `height` are the canvas as drawn: the picture's size.
   */
  | { t: 'frame'; header: VideoHeader; at: number; width: number; height: number; decoded: number; dropped: number }
  | WorkerStats
  /** The stream needs a key frame to go on (VideoPlayer.onNeedKeyframe). */
  | { t: 'keyframe' }
  /** VideoPlayer.error changed. '' is never sent: the player does not take an error back either. */
  | { t: 'error'; message: string }
  /** HEVC does not decode in this browser (VideoPlayer.onCodecFailed). */
  | { t: 'codec-failed'; codec: 'hevc'; reason: string };

/**
 * The message for one encoded frame, and what goes with it by handing over. The bytes are not copied: `data`'s buffer
 * is the worker's afterwards and empty here, so the caller must be done with it (the bridge client is: a frame's bytes
 * are a message of their own, read once).
 */
export function pushMessage(header: VideoHeader, data: Uint8Array): { message: ToWorker; transfer: ArrayBuffer[] } {
  const buffer = data.buffer as ArrayBuffer;
  return { message: { t: 'push', header, buffer, offset: data.byteOffset, length: data.byteLength }, transfer: [buffer] };
}

/** The frame's bytes on the worker's side: the same view the page had, on the buffer that was handed over. */
export function pushedBytes(m: { buffer: ArrayBuffer; offset: number; length: number }): Uint8Array {
  return new Uint8Array(m.buffer, m.offset, m.length);
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const count = (v: unknown): v is number => num(v) && v >= 0;
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function readHeader(v: unknown): VideoHeader | null {
  if (!record(v) || !num(v.codec) || typeof v.key !== 'boolean' || !num(v.frameId) || !num(v.inputSeq) || !num(v.ptsMs)) return null;
  return { codec: v.codec, key: v.key, frameId: v.frameId, inputSeq: v.inputSeq, ptsMs: v.ptsMs };
}

const SAMPLE_KEYS = ['shown', 'gapMaxMs', 'hitches', 'underruns', 'skipped', 'lateMaxMs', 'decodeMaxMs', 'decodeQueueMax', 'resyncs'] as const;

function readSample(v: unknown): DisplaySample | null {
  if (!record(v)) return null;
  for (const k of SAMPLE_KEYS) if (!count(v[k])) return null;
  return Object.fromEntries(SAMPLE_KEYS.map((k) => [k, v[k]])) as unknown as DisplaySample;
}

/**
 * A message from the worker, or null when it is not one. The numbers go straight into what the page shows and sends to
 * the bridge, and into "how long since the last frame": one that is not a number there would stay for good, so anything
 * odd is left out as a whole instead.
 */
export function readFromWorker(data: unknown): FromWorker | null {
  if (!record(data)) return null;
  if (data.t === 'keyframe') return { t: 'keyframe' };
  if (data.t === 'error') return typeof data.message === 'string' && data.message !== '' ? { t: 'error', message: data.message } : null;
  if (data.t === 'codec-failed') return data.codec === 'hevc' && typeof data.reason === 'string' ? { t: 'codec-failed', codec: 'hevc', reason: data.reason } : null;
  if (data.t === 'frame') {
    const header = readHeader(data.header);
    if (!header || !num(data.at) || !count(data.width) || !count(data.height) || !count(data.decoded) || !count(data.dropped)) return null;
    return { t: 'frame', header, at: data.at, width: data.width, height: data.height, decoded: data.decoded, dropped: data.dropped };
  }
  if (data.t === 'stats') {
    const sample = readSample(data.sample);
    if (!sample || !count(data.decoded) || !count(data.dropped) || !count(data.resyncs) || !count(data.waiting) || !count(data.gen)) return null;
    if (!count(data.delayMs) || !count(data.intervalMs) || !count(data.worstLateMs)) return null;
    return {
      t: 'stats', sample, decoded: data.decoded, dropped: data.dropped, resyncs: data.resyncs, waiting: data.waiting,
      gen: data.gen, delayMs: data.delayMs, intervalMs: data.intervalMs, worstLateMs: data.worstLateMs,
    };
  }
  return null;
}

export const emptySample = (): DisplaySample => ({ shown: 0, gapMaxMs: 0, hitches: 0, underruns: 0, skipped: 0, lateMaxMs: 0, decodeMaxMs: 0, decodeQueueMax: 0, resyncs: 0 });

/**
 * Two windows of the display meter, one after the other, as one: the page asks once a second and the worker sends
 * several in that time. Counts add up; "the longest" and "the most" keep the larger. (A standstill that lies across
 * two windows is counted by the meter in the window it ended in, so nothing is lost at the seam.)
 */
export function mergeSamples(a: DisplaySample, b: DisplaySample): DisplaySample {
  return {
    shown: a.shown + b.shown,
    hitches: a.hitches + b.hitches,
    underruns: a.underruns + b.underruns,
    skipped: a.skipped + b.skipped,
    resyncs: a.resyncs + b.resyncs,
    gapMaxMs: Math.max(a.gapMaxMs, b.gapMaxMs),
    lateMaxMs: Math.max(a.lateMaxMs, b.lateMaxMs),
    decodeMaxMs: Math.max(a.decodeMaxMs, b.decodeMaxMs),
    decodeQueueMax: Math.max(a.decodeQueueMax, b.decodeQueueMax),
  };
}
