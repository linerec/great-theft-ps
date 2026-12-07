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
