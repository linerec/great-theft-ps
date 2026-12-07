// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions behind how the player looks, kept out of the files that need a browser so that they can be tested: the
// charts of the connection, when the box over the picture goes, what the end of a session says, and whether a saved
// frame is a picture at all.

import { t } from '../src/i18n/index.ts';

/** What a small chart draws: always a base line, and the values as a line once there are two of them. */
export type SparkPlan = { baseline: number; points: Array<[number, number]> };

/**
 * The chart of the last `size` values, the newest at the right edge, scaled so that `top` (what the line should reach,
 * such as the frame rate asked for) fits. With fewer than two values there is no line (no points), only the base line:
 * the box was empty, which read as broken rather than as "not measured yet".
 */
export function sparkPlan(values: readonly number[], size: number, top: number, w: number, h: number): SparkPlan {
  const baseline = h - 6;
  if (values.length < 2) return { baseline, points: [] };
  const max = Math.max(top, ...values, 1);
  const step = w / (size - 1);
  const x0 = w - (values.length - 1) * step;
  return { baseline, points: values.map((v, i) => [x0 + i * step, baseline - (v / max) * (h - 12)]) };
}

/** The box over the picture ("Connecting to…") stays at least this long, so that a quick connection does not flash it. */
export const OVERLAY_MIN_MS = 400;
/** How long it takes to fade into the picture. */
export const OVERLAY_FADE_MS = 250;
/** How long after the stream is ready the box waits for the first frame before it goes anyway (a black picture is still the game). */
export const FIRST_FRAME_WAIT_MS = 3000;

/**
 * Whether the box over the picture may start to fade, now that the stream is ready. It went the moment the stream was
 * ready, before a frame had been drawn (a black box between the two), and a connection that was ready at once flashed
 * it for a few frames. `shownAt` is when it began to say "Connecting", `readyAt` when the stream was ready, `framed`
 * whether a frame of this stream has been decoded.
 */
export function overlayMayFade(o: { shownAt: number; readyAt: number; now: number; framed: boolean }): boolean {
  if (o.now - o.shownAt < OVERLAY_MIN_MS) return false;
  return o.framed || o.now - o.readyAt >= FIRST_FRAME_WAIT_MS;
}

/** A session that was played, for the words shown when the person ends it. */
export interface PlayedSession {
  seconds: number;
  /** The mean of the frame rates seen each second while there was a picture; null when there never was one. */
  fpsAverage: number | null;
  hitches: number;
}

/**
 * Keeps what a session was like while it plays: how long, the frame rate each second, the picture stalls. Started when
 * the stream is ready, fed with the numbers of each second (the same as the signal indicator), ended when it closes.
 */
export class SessionTally {
  #since = 0;
  #running = false;
  #fpsSum = 0;
  #fpsCount = 0;
  #hitches = 0;
  #last: PlayedSession | null = null;

  start(now: number): void {
    this.#since = now;
    this.#running = true;
    this.#fpsSum = 0;
    this.#fpsCount = 0;
    this.#hitches = 0;
    this.#last = null;
  }

  /** The numbers of one second: the frames received in it, and the stalls seen since the stream started. */
  sample(fps: number, hitchesTotal: number): void {
    if (!this.#running) return;
    // A second with no frame at all (the start, a pause of the stream) says nothing about how smooth the picture was.
    if (fps > 0) {
      this.#fpsSum += fps;
      this.#fpsCount++;
    }
    this.#hitches = hitchesTotal;
  }

  /** The session that just ended, or null if none had started. Asked again, it gives the same one until the next start. */
  end(now: number): PlayedSession | null {
    if (this.#running) {
      this.#last = { seconds: Math.max(0, (now - this.#since) / 1000), fpsAverage: this.#fpsCount ? this.#fpsSum / this.#fpsCount : null, hitches: this.#hitches };
      this.#running = false;
    }
    return this.#last;
  }

  /** Forget the last session (a new connection is being made, or the person cancelled one). */
  clear(): void {
    this.#running = false;
    this.#last = null;
  }
}

/** One line on how a session went: "47 min played · 58 fps on average · 2 picture stalls". */
export function sessionSummary(p: PlayedSession): string {
  const minutes = Math.round(p.seconds / 60);
  const played =
    p.seconds < 60 ? t('{seconds} s played', { seconds: Math.round(p.seconds) })
    : minutes < 60 ? t('{minutes} min played', { minutes })
    : t('{hours} h {minutes} min played', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  const parts = [played];
  if (p.fpsAverage !== null) parts.push(t('{fps} fps on average', { fps: Math.round(p.fpsAverage) }));
  parts.push(p.hitches === 0 ? t('no picture stalls') : p.hitches === 1 ? t('1 picture stall') : t('{count} picture stalls', { count: p.hitches }));
  return parts.join(' · ');
}

/** The width of the copy of the last frame kept for the backdrop: it is blurred, so a small one is all it needs. */
export const BACKDROP_WIDTH = 320;

/**
 * Whether a small copy of the picture shows anything: a canvas that had no frame yet, or that a browser would not let be
 * read (a WebGL one), copies as black or as nothing. At least 2 % of the pixels (every fourth one looked at) must be
 * clearly lit and drawn.
 */
export function hasPicture(rgba: Uint8ClampedArray): boolean {
  let lit = 0;
  let seen = 0;
  for (let i = 0; i + 3 < rgba.length; i += 16) {
    seen++;
    const luma = 0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!;
    if (rgba[i + 3]! > 128 && luma > 24) lit++;
  }
  return seen > 0 && lit / seen >= 0.02;
}
