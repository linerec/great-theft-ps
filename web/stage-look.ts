// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions behind how the player looks, kept out of the files that need a browser so that they can be tested: the
// charts of the connection, when the box over the picture goes, what the end of a session says, and whether a saved
// frame is a picture at all.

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
