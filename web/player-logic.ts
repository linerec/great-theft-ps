// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions of the player's interface, apart from the drawing, so that they can be tested without a browser:
// when the controls over the picture hide, how good the connection is, what a screenshot is called, which clip format
// the browser can make, how the picture is adjusted, and when the time left is worth a warning.

import { N_, t } from '../src/i18n/index.ts';

/** A short socket interruption keeps the player, its controls and its quota clock running. */
export const sessionActive = (state: string): boolean => state === 'ready' || state === 'resuming';

// ------------------------------------------------------------------ the controls over the picture

/**
 * Whether the bar over the picture is showing. It shows while the person is doing something (moving the mouse, pressing a
 * key, touching), or has the pointer on it, or has a panel of it open; it hides after `idleMs` of quiet. While the mouse is
 * captured by the game (pointer lock) it is always hidden: the person is playing, and Esc brings it back at once.
 */
export class HudVisibility {
  live = false;
  locked = false;
  panelOpen = false;
  hovering = false;
  readonly idleMs: number;
  #lastActivity = Number.NEGATIVE_INFINITY;

  constructor(idleMs = 2800) {
    this.idleMs = idleMs;
  }

  /** Something the person did. */
  poke(now: number): void {
    this.#lastActivity = now;
  }

  setLocked(locked: boolean, now: number): void {
    if (this.locked && !locked) this.poke(now); // let go of the mouse: the controls are what they want next
    this.locked = locked;
  }

  setLive(live: boolean, now: number): void {
    if (live && !this.live) this.poke(now);
    this.live = live;
  }

  visible(now: number): boolean {
    if (!this.live || this.locked) return false;
    if (this.panelOpen || this.hovering) return true;
    return now - this.#lastActivity < this.idleMs;
  }
}

// ------------------------------------------------------------------ how good is the connection

export type LinkQuality = 'great' | 'good' | 'fair' | 'poor' | 'none';

export interface LinkSample {
  /** Frames received in the last second. */
  fps: number;
  /** What the quality preset asks for (0: not known). */
  wantFps: number;
  /** Round trip to the bridge. 0: not measured yet. */
  rttMs: number;
  /** Frames that were late enough to look like a stutter, in the last ten seconds. */
  hitchesLast10s: number;
}

/** A word for the signal indicator. It judges what the person feels (smoothness, delay), not the line's name. */
export function rateConnection(s: LinkSample): LinkQuality {
  if (s.fps <= 0) return 'none';
  const ratio = s.wantFps > 0 ? s.fps / s.wantFps : 1;
  if (ratio < 0.5 || s.rttMs > 150 || s.hitchesLast10s >= 6) return 'poor';
  if (ratio < 0.8 || s.rttMs > 80 || s.hitchesLast10s >= 3) return 'fair';
  if (s.rttMs > 40 || s.hitchesLast10s >= 1) return 'good';
  return 'great';
}

/** The words for each rating, kept as sentences to be shown through t() (the language can change while they are kept). */
export const QUALITY_TEXT: Record<LinkQuality, string> = { great: N_('Excellent'), good: N_('Good'), fair: N_('Fair'), poor: N_('Poor'), none: N_('No signal') };
/** Bars lit (of four) for each rating. */
export const QUALITY_BARS: Record<LinkQuality, number> = { great: 4, good: 3, fair: 2, poor: 1, none: 0 };

/**
 * What the signal indicator over the picture says. Until the first picture of a stream has come, a second with no frames is
 * a stream starting (a console that was just woken takes seconds), not a lost signal: it says so in neutral words
 * ('waiting', drawn grey), instead of "No signal".
 */
export function signalReadout(s: { fps: number; rttMs: number; quality: LinkQuality; sawFrame: boolean }): { q: LinkQuality | 'waiting'; text: string } {
  if (!s.sawFrame) return { q: 'waiting', text: t('Receiving picture…') };
  if (s.fps <= 0) return { q: 'none', text: t('No signal') };
  return { q: s.quality, text: `${s.fps} fps${s.rttMs > 0 ? ` · ${Math.round(s.rttMs)} ms` : ''}` };
}

/** The first lines of the touch pad's menu: one plain word for the signal, and the numbers under it for whoever wants them. */
export function touchStatus(s: { quality: LinkQuality; sawFrame: boolean; fps: number; kbps: number; delayMs: number; hitches: number }): { word: string; detail: string } {
  if (!s.sawFrame) return { word: t('Receiving picture…'), detail: '' };
  return {
    word: t('Signal: {quality}', { quality: t(QUALITY_TEXT[s.quality]) }),
    detail: t('{fps} fps · {kbps} kbps · display delay {delay} ms · hitches {count}', { fps: s.fps, kbps: s.kbps, delay: s.delayMs.toFixed(0), count: s.hitches }),
  };
}

// ------------------------------------------------------------------ a line that cannot carry the picture

/** The presets from the lightest up: "one step lower" is the one before. */
export const QUALITY_LADDER = ['saver', 'balanced', 'low-latency', 'quality'] as const;
/** The preset one step lighter, or null at the bottom (and for a name that is no preset). */
export function lowerQuality(preset: string): string | null {
  const i = (QUALITY_LADDER as readonly string[]).indexOf(preset);
  return i > 0 ? QUALITY_LADDER[i - 1]! : null;
}

/**
 * Says when to offer a lighter picture. Nothing tells the console to send less while it plays, so a line that got
 * narrower keeps getting the same bitrate and the picture stutters for as long as it lasts; the way out is a lower
 * preset, which on a console means connecting again (a few seconds). That is the person's to decide, in the middle of a
 * game: this only says when the question is worth asking. Fed once a second.
 *
 * A second is bad when clearly fewer pictures came than were asked for, or the screen stuttered more than once. It
 * asks when half of the last twenty seconds were bad, not during the first seconds of a stream (a stream starts
 * unevenly), and then keeps quiet for three minutes. A second with no picture at all says nothing about the line
 * (a hidden tab, a connection being taken back) and is left out.
 */
export class StepDownAdvisor {
  static readonly WINDOW_S = 20;
  static readonly BAD_S = 10;
  static readonly WARMUP_MS = 15_000;
  static readonly QUIET_MS = 180_000;
  #bad: boolean[] = [];
  #quietUntil = 0;

  /** A stream starts, or its quality changed: what was seen before says nothing about this one. */
  restart(now: number): void {
    this.#bad = [];
    this.#quietUntil = Math.max(this.#quietUntil, now + StepDownAdvisor.WARMUP_MS);
  }

  /** One second of the stream. True: offer the lighter picture now. */
  push(s: { now: number; fps: number; wantFps: number; hitches: number }): boolean {
    // Quiet (the first seconds of a stream, or just asked): those seconds are not held against the line afterwards either.
    if (s.fps <= 0 || s.wantFps <= 0 || s.now < this.#quietUntil) return false;
    this.#bad.push(s.fps < s.wantFps * 0.75 || s.hitches >= 2);
    if (this.#bad.length > StepDownAdvisor.WINDOW_S) this.#bad.shift();
    if (this.#bad.filter(Boolean).length < StepDownAdvisor.BAD_S) return false;
    this.#bad = [];
    this.#quietUntil = s.now + StepDownAdvisor.QUIET_MS;
    return true;
  }
}

/** The last `size` numbers, oldest first: what a small chart draws. */
export class Series {
  readonly size: number;
  #values: number[] = [];
  constructor(size = 60) {
    this.size = size;
  }
  push(v: number): void {
    this.#values.push(v);
    if (this.#values.length > this.size) this.#values.shift();
  }
  get values(): readonly number[] {
    return this.#values;
  }
  /** The sum of the last `n` values. */
  sumLast(n: number): number {
    let sum = 0;
    for (const v of this.#values.slice(-n)) sum += v;
    return sum;
  }
  get last(): number {
    return this.#values[this.#values.length - 1] ?? 0;
  }
  get max(): number {
    return this.#values.length ? Math.max(...this.#values) : 0;
  }
  clear(): void {
    this.#values = [];
  }
}

// ------------------------------------------------------------------ clock, names, formats

/** "5" -> "0:05", "754" -> "12:34", "3723" -> "1:02:03". */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** The file name of a screenshot or clip: gtp-20261124-193005.png (the person's own clock). */
export function captureName(when: Date, ext: string): string {
  return `gtp-${when.getFullYear()}${two(when.getMonth() + 1)}${two(when.getDate())}-${two(when.getHours())}${two(when.getMinutes())}${two(when.getSeconds())}.${ext}`;
}

const CLIP_TYPES = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'];

/** The first clip format the browser can record, with the file extension it takes. Null: this browser cannot record. */
export function pickClipFormat(supported: (type: string) => boolean): { type: string; ext: 'webm' | 'mp4' } | null {
  for (const type of CLIP_TYPES) if (supported(type)) return { type, ext: type.startsWith('video/mp4') ? 'mp4' : 'webm' };
  return null;
}

/** A clip is kept in memory until it is saved, so it has a length it cannot go beyond. */
export const MAX_CLIP_SECONDS = 300;

// ------------------------------------------------------------------ the picture

/** Keep the last picture during reconnect, with a status that is visible in full screen too. */
export function pictureFallback(state: string, frameAgeMs: number): { keepPicture: boolean; text: string } | null {
  if (state === 'resuming') return { keepPicture: true, text: t('Reconnecting…') };
  if (state === 'ready' && frameAgeMs <= 1500) return null;
  return { keepPicture: false, text: state === 'ready' ? t('Waiting for video…') : '' };
}

/**
 * The page's viewport. While a game is on (and in full screen) the page cannot be zoomed: two fingers on the touch pad, or
 * a double tap, zoomed the whole page in, and an iPhone does not zoom back by itself; setting the limit also takes back a
 * zoom that was already there. Outside a game the page zooms as any page does.
 */
export function viewportContent(playing: boolean): string {
  return playing ? 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover' : 'width=device-width, initial-scale=1, viewport-fit=cover';
}

/** The size of the words drawn over the picture (and of the box behind them), for a canvas of this size: 1/30 of its height, never under 16. */
export function fallbackTextBox(width: number, height: number): { size: number; boxW: number; boxH: number } {
  const size = Math.max(16, Math.round(height / 30));
  return { size, boxW: Math.min(width, size * 15), boxH: Math.round(size * 2.5) };
}

/**
 * How the picture is shown is not a choice any more: always whole, in its own proportions. "Fill (edges cropped)" made
 * a phone's full screen look zoomed in (a 16:9 picture on a 19.5:9 screen loses a sixth of its height), and a "fit" saved
 * by an older page is ignored.
 */
export interface PictureLook {
  /** Percent: 100 is the picture as it comes. */
  brightness: number;
  contrast: number;
  saturation: number;
}
export const DEFAULT_LOOK: PictureLook = { brightness: 100, contrast: 100, saturation: 100 };

/** A number held in range; anything that is not a number (null would count as 0) goes back to the default. */
const clamp = (v: unknown, lo: number, hi: number, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

/** What a saved look says, made safe: anything odd goes back to the default. */
export function readLook(raw: unknown): PictureLook {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    brightness: clamp(o.brightness, 50, 150, 100),
    contrast: clamp(o.contrast, 50, 150, 100),
    saturation: clamp(o.saturation, 0, 200, 100),
  };
}

/** The CSS filter for a look: "none" when nothing is changed, so the browser does no extra work for it. */
export function lookFilter(l: PictureLook): string {
  if (l.brightness === 100 && l.contrast === 100 && l.saturation === 100) return 'none';
  return `brightness(${l.brightness}%) contrast(${l.contrast}%) saturate(${l.saturation}%)`;
}

// ------------------------------------------------------------------ the time left today

/**
 * Which of the warning points (seconds left) were passed between two readings. Counting down from 400 s to 290 s passes
 * 300; a reading that goes up (a new day, more minutes given) passes none and lets the points be used again.
 */
export function warningsCrossed(before: number, after: number, points: readonly number[] = [600, 300, 60]): number[] {
  if (after >= before) return [];
  return points.filter((p) => before > p && after <= p);
}

/**
 * The time left now, from what the bridge last said (`remaining` seconds, heard at `heardAt`). It is counted down only while
 * a stream is running: the bridge counts a day's minutes from the moment the picture starts, so a page that is only open
 * has used none. Null: no limit.
 */
export function timeLeft(s: { remaining: number | null; heardAt: number; now: number; streaming: boolean }): number | null {
  if (s.remaining === null) return null;
  return s.streaming ? Math.max(0, s.remaining - (s.now - s.heardAt) / 1000) : s.remaining;
}

/**
 * The line a warning says, over the picture: how long, and what to do (a child who is told only "5 min" loses the game
 * they did not save). `bedtime`: it is the end of the member's hours that ends the game, not their minutes.
 */
export function warningText(seconds: number, bedtime = false): string {
  if (bedtime) return seconds <= 60 ? t('1 min until bedtime. Save your game now: it ends in a minute.') : t('{minutes} min until bedtime. Save your game now.', { minutes: Math.round(seconds / 60) });
  if (seconds <= 60) return t('1 min left. Save your game now: it ends in a minute.');
  return t('{minutes} min left today. Save your game now.', { minutes: Math.round(seconds / 60) });
}

/** How long a warning stays over the picture: the last one longer. */
export const warningShownMs = (seconds: number): number => (seconds <= 60 ? 20_000 : 12_000);

/** Who holds the console, as the bridge says when it is taken (src/bridge/server.ts Holder). */
export interface Holder {
  name: string | null;
  since: number;
  remainingSeconds: number | null;
}

/** "19:10": a time of day on this device's clock, the way a family says when somebody started. */
export function timeOfDay(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Who is playing, for somebody who finds the console taken: "Jiho is playing (since 19:10, 23 min left)." */
export function describeHolder(h: Holder): string {
  const since = timeOfDay(h.since);
  if (h.name === null) return t('Another device is using this PS5 (since {since}).', { since });
  if (h.remainingSeconds === null) return t('{name} is playing (since {since}).', { name: h.name, since });
  return t('{name} is playing (since {since}, {minutes} min left).', { name: h.name, since, minutes: Math.ceil(h.remainingSeconds / 60) });
}

/** What a closed connection's reason is called for the person (the page's own words are English codes). */
export function describeClosed(detail: string, holder: Holder | null = null): string {
  if (detail === '' || detail === 'disconnected') return t('Disconnected.');
  if (detail === 'connection failed') return t('Could not reach the server. Try again in a moment.');
  if (detail === 'another client is connected') return holder ? describeHolder(holder) : t('Another device is using this PS5.');
  return detail;
}

/** A name's first letter for the round badge: a letter, a Hangul syllable or a digit, upper-cased. */
export function initialOf(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toUpperCase() : '?';
}

// ------------------------------------------------------------------ the setup steps

export type StepState = 'done' | 'now' | 'todo' | 'dev';
export type SetupStep = 'bridge' | 'discovery' | 'register' | 'connect' | 'picture';

/**
 * Where each of the five setup steps stands, from what the page knows. `presence` is what the console answered to a
 * look (`ready`, `standby`, `absent`) and `linkState` the stream's own state.
 */
export function setupSteps(o: { apiOk: boolean; hasConsole: boolean; presence?: string | undefined; linkState: string }): Array<[SetupStep, StepState]> {
  const reachable = o.presence === 'ready' || o.presence === 'standby';
  const streaming = sessionActive(o.linkState);
  return [
    ['bridge', o.apiOk ? 'done' : 'now'],
    ['discovery', !o.hasConsole ? 'todo' : reachable ? 'done' : o.presence === 'absent' ? 'now' : 'todo'],
    ['register', o.hasConsole ? 'done' : o.apiOk ? 'now' : 'todo'],
    ['connect', streaming ? 'done' : o.hasConsole && reachable ? 'now' : 'todo'],
    ['picture', streaming ? 'done' : 'todo'],
  ];
}

/** Once every step stands, the five dots say nothing a single line does not. */
export const setupDone = (steps: Array<[SetupStep, StepState]>): boolean => steps.every(([, state]) => state === 'done');

/** Did the stream end with something wrong (a reason other than "you disconnected")? */
export const closedWithError = (state: string, detail: string): boolean => state === 'closed' && detail !== '' && detail !== 'disconnected';

/**
 * How the setup steps are shown: the five steps, the one line "Setup complete", or nothing. Once a stream has worked in this
 * browser (`connectedBefore`, kept in localStorage) the steps are of no use to someone who connects every day, so they are
 * left out, until something is wrong again: the bridge or the console cannot be reached, there is no console, or the last
 * stream ended with an error. Before that, "Connect" being the next step is no trouble.
 */
export function stepsView(o: { steps: Array<[SetupStep, StepState]>; connectedBefore: boolean; failed: boolean }): 'steps' | 'done' | 'hidden' {
  const trouble = o.failed || o.steps.some(([step, state]) => state === 'now' && step !== 'connect');
  if (o.connectedBefore && !trouble) return 'hidden';
  return setupDone(o.steps) ? 'done' : 'steps';
}

/** The key in this browser that says a stream has worked here once. */
export const CONNECTED_KEY = 'gtp.connectedOnce';

/**
 * What the console card says of a console: what it answered to the last look, or "playing" while a stream from it runs (the
 * look before the stream said "rest mode", and the console was woken since).
 */
export function presenceShown(presence: string | undefined, streaming: boolean): 'checking' | 'ready' | 'standby' | 'absent' | 'playing' {
  if (streaming) return 'playing';
  return presence === 'ready' || presence === 'standby' || presence === 'absent' ? presence : 'checking';
}

/** Is the bridge asking for a login (an account bridge, nobody logged in)? Then the page has nothing to say but the login. */
export const needsLogin = (r: { status: number; data: Record<string, unknown> } | null): boolean => r?.status === 401 && r.data.login === true;

// ------------------------------------------------------------------ a decoder time stamp of a frame's own

/**
 * The time stamp a frame goes into the decoder with, in microseconds: its own (`ptsMs`), or one more than the last when that
 * would not be later. The page finds a decoded frame's header again by this number, and the bridge stamps frames with the ms
 * they arrived in: after a stall they come in a burst, two in one ms, and with the same number the first came out with the
 * second's header and the second with none (it was then paced as frame 0, at the moment pacing matters most).
 */
export function frameStampUs(lastUs: number, ptsMs: number): number {
  return Math.max(lastUs + 1, Math.round(ptsMs * 1000));
}


/**
 * Whether a pad state is someone playing: a button held, a trigger pulled (0 to 255), or a stick off centre (beyond the drift a resting
 * stick shows). The picture's pacing holds frames back less while this is so (Playout.active).
 */
export function padBusy(s: { buttons: number; l2: number; r2: number; leftX: number; leftY: number; rightX: number; rightY: number }): boolean {
  const STICK = 0.12;
  return s.buttons !== 0 || s.l2 > 12 || s.r2 > 12 || Math.abs(s.leftX) > STICK || Math.abs(s.leftY) > STICK || Math.abs(s.rightX) > STICK || Math.abs(s.rightY) > STICK;
}

/** The console as a person knows it: "PS5", not the name of its protocol ("ps5-1"). */
export const consoleKind = (target: string): 'PS4' | 'PS5' => (/^ps4/i.test(target) ? 'PS4' : 'PS5');
