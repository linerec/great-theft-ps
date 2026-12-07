// SPDX-License-Identifier: AGPL-3.0-only
//
// How the mouse feels, in terms a person can try one after another while playing: a few starting points, a step for the
// sensitivity that can be pressed during the game, and the rule that keeps a mouse movement from being counted twice.
// The translation itself (counts to stick) is in src/engine/mouse.ts; this file only picks values for it.

import type { Feel } from '../src/engine/feel-study.ts';
import { N_ } from '../src/i18n/index.ts';

/** The mouse settings of the profile that these controls change (defined with the study of the feel, which records them). */
export type { Feel };

export interface FeelPreset {
  id: 'sharp' | 'balanced' | 'smooth';
  /** A sentence to be shown through t() (the table is kept, the language can change). */
  name: string;
  hint: string;
  /** The values it sets (the sensitivity stays what the person chose). */
  set: Pick<Feel, 'smoothingMs' | 'smoothingFadeRate' | 'carryMs' | 'curve'>;
}

/**
 * Starting points to compare, not measured optima. They differ in the low-pass filter only, because that is what sets the
 * delay and the evenness (tools/research/feel-sim.mjs, in the engine alone, against a game that is what the profile says):
 *  - "sharp", no filter: no delay at all, but a slow pan reaches the game as ones and zeros (the angle per frame spreads
 *    18 % at 3 deg/s). The owner found it the best in GTA V on the PS5 (2026-11-29), and the page starts with it;
 *  - "balanced", 12 ms that fades out between 20 and 40 deg/s: as even as "smooth" at the slow pan (7 %) and no delay and
 *    no run-on for a real turn;
 *  - "smooth", 12 ms at every speed: the slow pan is even (7 %), but a turn starts 24 ms late and runs 92 ms on after the
 *    hand stops.
 * The carry-over is 100 ms in all three: it only acts on a swipe faster than the game can turn, and against GTA V's slow
 * full-stick turn 300 ms made a quick swipe run on well past where the hand stopped.
 */
export const FEEL_PRESETS: readonly FeelPreset[] = [
  { id: 'sharp', name: N_('Crisp'), hint: N_('No delay at all; what the page starts with. The view may tremble a little when you move very slowly.'), set: { smoothingMs: 0, smoothingFadeRate: 0, carryMs: 100, curve: 1 } },
  { id: 'balanced', name: N_('Balanced'), hint: N_('Smooth when you move slowly, no delay when you turn.'), set: { smoothingMs: 12, smoothingFadeRate: 40, carryMs: 100, curve: 1 } },
  { id: 'smooth', name: N_('Smooth'), hint: N_('Always smooth, but it starts a little late when you begin to turn and runs on for about 0.1 s after your hand stops.'), set: { smoothingMs: 12, smoothingFadeRate: 0, carryMs: 100, curve: 1 } },
];

/** The preset these values are, or null when they have been changed by hand. */
export function presetOf(f: Pick<Feel, 'smoothingMs' | 'smoothingFadeRate' | 'carryMs' | 'curve'>): FeelPreset['id'] | null {
  const hit = FEEL_PRESETS.find((p) => p.set.smoothingMs === f.smoothingMs && p.set.smoothingFadeRate === f.smoothingFadeRate && p.set.carryMs === f.carryMs && p.set.curve === f.curve);
  return hit ? hit.id : null;
}

export const SENSITIVITY_MIN = 0.005;
export const SENSITIVITY_MAX = 0.3;

/**
 * One step of the sensitivity: 6 % up or down, which is small enough to find a setting and large enough to feel after
 * one press. It is a ratio, so the same step is as noticeable at 0.02 as at 0.2. Held within the range of the slider.
 */
export function stepSensitivity(current: number, direction: 1 | -1): number {
  const next = current * (direction === 1 ? 1.06 : 1 / 1.06);
  const clamped = Math.min(SENSITIVITY_MAX, Math.max(SENSITIVITY_MIN, next));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * A mouse movement reaches the page twice: at once as a raw update, and about a frame later, summed, as an ordinary
 * move. The raw one is first by up to a frame, so it is used whenever the browser sends it; the ordinary one only
 * counts when no raw update came lately (a browser without them, or a page that is not allowed them).
 */
export class RawMouseGate {
  #rawAt = -Infinity;
  readonly quietMs: number;

  constructor(quietMs = 120) {
    this.quietMs = quietMs;
  }

  /** A raw update arrived. */
  raw(now: number): void {
    this.#rawAt = now;
  }

  /** Should an ordinary move at `now` be counted? */
  ordinary(now: number): boolean {
    return now - this.#rawAt >= this.quietMs;
  }

  /** Forget what was seen (the mouse was let go and taken again). */
  reset(): void {
    this.#rawAt = -Infinity;
  }
}

// ------------------------------------------------------------------ the sensitivity in units a person already knows
//
// The sensitivity here is degrees of turn per mouse count, the same unit PC games use under the hood: each multiplies its
// own number by a fixed "yaw" per count. So a sensitivity from another game carries over exactly (same mouse, same DPI),
// as long as the profile's idea of the console game is right (a measured game; see calibrate-console.ts). Only yaws that
// are well established are listed (the engines' own m_yaw and the values the conversion sites agree on); Fortnite's
// changed with its versions and is left out.

/** PC games whose sensitivity is `yaw × the number in the game's menu` degrees per count. Names of games: not translated. */
export const SENS_GAMES: ReadonlyArray<{ id: string; name: string; yaw: number }> = [
  { id: 'source', name: 'CS2 / Apex Legends', yaw: 0.022 },
  { id: 'valorant', name: 'Valorant', yaw: 0.07 },
  { id: 'overwatch', name: 'Overwatch 2', yaw: 0.0066 },
];

const CM_PER_INCH = 2.54;

/** Degrees per count for a sensitivity of `sens` in a game whose yaw is `yaw`. */
export const degPerCountFromGame = (yaw: number, sens: number): number => yaw * sens;

/** Degrees per count for a full turn every `cm` centimetres at `dpi` counts per inch. */
export const degPerCountFromCm360 = (cm: number, dpi: number): number => (360 * CM_PER_INCH) / (cm * dpi);

/** Centimetres of mouse travel for a full turn. */
export const cm360Of = (degPerCount: number, dpi: number): number => (360 * CM_PER_INCH) / (degPerCount * dpi);

/** The hand speed (cm/s) at which the camera reaches `maxDegPerSec`; a faster hand asks for more than the game can turn. */
export const ceilingHandSpeed = (degPerCount: number, dpi: number, maxDegPerSec: number): number => (maxDegPerSec / degPerCount / dpi) * CM_PER_INCH;

/**
 * A quick aiming movement of the hand is well over this (cm/s). When the game's top turn speed is reached below it, ordinary
 * quick turns are cut to the game's speed and finished afterwards by the carry-over: worth a word, not a refusal.
 */
export const QUICK_HAND_CM_S = 20;

export type SensSource = { kind: 'game'; yaw: number; sens: number } | { kind: 'cm360'; cm: number };

export interface SensResult {
  /** What the slider is set to, within its range. */
  degPerCount: number;
  /** The conversion fell outside the slider and was brought to its end. */
  clamped: boolean;
  /** At this DPI, for the line that says what it means. */
  cm360: number;
  /** The hand speed at which the game's top turn speed is reached (cm/s). */
  ceilingCmPerSec: number;
  /** That speed is below an ordinary quick movement of the hand. */
  tooFast: boolean;
}

/** Turn a sensitivity from another game, or a cm/360, into this page's, and say what the game's top speed makes of it. Null for a value that is not a number above zero. */
export function convertSensitivity(source: SensSource, dpi: number, maxDegPerSec: number): SensResult | null {
  const raw = source.kind === 'game' ? degPerCountFromGame(source.yaw, source.sens) : source.kind === 'cm360' ? degPerCountFromCm360(source.cm, dpi) : NaN;
  if (!(raw > 0) || !Number.isFinite(raw) || !(dpi > 0) || !(maxDegPerSec > 0)) return null;
  const degPerCount = Math.round(Math.min(SENSITIVITY_MAX, Math.max(SENSITIVITY_MIN, raw)) * 10000) / 10000;
  const ceilingCmPerSec = ceilingHandSpeed(degPerCount, dpi, maxDegPerSec);
  return {
    degPerCount,
    clamped: Math.abs(degPerCount - raw) > 0.00005,
    cm360: cm360Of(degPerCount, dpi),
    ceilingCmPerSec,
    tooFast: ceilingCmPerSec < QUICK_HAND_CM_S,
  };
}

// ------------------------------------------------------------------ the offer to measure the game

/**
 * Is "this game has not been measured yet" shown? Only while the profile in use has no measured table (then the engine
 * works from a guess of the game, and a slow turn may sit inside its dead zone), and not for a profile whose offer was
 * put away: the person decides, the note does not come back for that profile.
 */
export function offerMeasuring(measured: boolean, profileName: string, dismissed: readonly string[]): boolean {
  return !measured && !dismissed.includes(profileName);
}

/** The list of profiles whose offer was put away, with this one added (the newest 50, so that it cannot grow without end). */
export function dismissMeasuring(dismissed: readonly string[], profileName: string): string[] {
  return [...dismissed.filter((n) => n !== profileName), profileName].slice(-50);
}
