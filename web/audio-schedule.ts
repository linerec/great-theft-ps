// SPDX-License-Identifier: AGPL-3.0-only
//
// When to start each piece of decoded sound. This project's own. Plain TypeScript with no browser APIs, so it is tested
// on its own (test/audio-schedule.test.ts).
//
// Sound is played by handing the sound card a piece at a time and saying WHEN to start it, in the sound card's own
// clock (the audio context's currentTime, in seconds). Pieces that follow each other seamlessly sound like one stream.
// Two things go wrong. If a piece arrives after the one before it has finished, there is a gap (an underrun): the
// pieces after it are then placed a little ahead of now again, which is the cushion that absorbs the next late piece.
// If many arrive in a burst (a tab that was in the background, a network hold-up that is released) the sound would run
// further and further behind the picture: pieces that are too far ahead are dropped, so the delay stays near its target.
//
// Decoded timestamps preserve the sample timeline across the asynchronous decoder, including time lost to missing frames.
//
// The target follows the picture (audioTargetMs below) and moves while the sound plays. It is reached gradually: when
// the sound runs ahead of the target a short silence (at most a frame) is put in, when it runs behind the target a whole
// frame is left out, at most once every ADJUST_EVERY pieces, and the piece before such a seam fades out and the piece
// after it fades in (fadeIn, fadeOut: the player shapes the samples), so there is no click. How far ahead the sound
// is placed is judged by the most of the last pieces (pieces that arrive late are placed closer to "now", which is the
// network's jitter, not a delay to correct).

export interface SchedulerOptions {
  /** How far ahead of "now" the first piece is placed, and what a restart after a gap goes back to. Seconds. */
  targetDelaySec: number;
  /** Pieces that would start more than this beyond the target are dropped. Seconds. Default 0.06. */
  maxAheadSec?: number;
  /** A piece placed closer to "now" than this counts as late (the card needs a moment to take it). Seconds. Default 0.005. */
  minLeadSec?: number;
}

/** Pieces looked at to judge the lead (200 ms of 10 ms frames), and the fewest before the first judgement. */
const LEAD_WINDOW = 20;
const LEAD_MIN = 10;
/** Pieces between two corrections. */
const ADJUST_EVERY = 6;
/** A lead this close to the target is left alone. Seconds. */
const TOLERANCE_SEC = 0.005;
/** The most silence put in at one seam. Seconds. */
const MAX_GAP_SEC = 0.01;

export class AudioScheduler {
  #target: number;
  #maxAhead: number;
  #minLead: number;
  #next = 0;
  #previousEnd: number | null = null;
  #started = false;
  /** Times the schedule ran dry: a gap in the sound. */
  underruns = 0;
  /** Pieces left out because they came too far ahead of the clock. */
  dropped = 0;
  /** Seams made to follow the target: silences put in, and frames left out (counted in `dropped` too). */
  stretched = 0;
  trimmed = 0;
  /** After place(): whether the piece just placed should fade in at its start, and out at its end (a seam is next to it). */
  fadeIn = false;
  fadeOut = false;
  /** How far ahead of the clock each of the last pieces was placed (corrected for the seams made since). */
  #leads: number[] = [];
  /** Pieces placed since the last seam. */
  #sinceSeam = 0;
  /** Decided while placing the piece before: put this much silence before the next piece, or leave the next piece out. */
  #pending: { gap: number } | 'trim' | 'fade-in' | null = null;

  constructor(o: SchedulerOptions) {
    this.#target = o.targetDelaySec;
    this.#maxAhead = o.maxAheadSec ?? 0.06;
    this.#minLead = o.minLeadSec ?? 0.005;
  }

  get targetDelaySec(): number {
    return this.#target;
  }

  /** The delay the sound will be played at from now on. Reached gradually while it plays (see the top of this file). */
  setTarget(sec: number): void {
    this.#target = sec;
  }

  /** Forget the schedule: the next piece is placed afresh (after a pause, a hidden tab, a new connection). */
  reset(): void {
    this.#started = false;
    this.#next = 0;
    this.#previousEnd = null;
    this.#leads = [];
    this.#sinceSeam = 0;
    this.#pending = null;
  }

  /** How much sound is scheduled ahead of `now`, seconds (0 when nothing is). */
  bufferedSec(now: number): number {
    return this.#started ? Math.max(0, this.#next - now) : 0;
  }

  /**
   * When a piece of `duration` seconds should start, given the clock's `now`; or null when it is too far ahead and must
   * be dropped. `timestamp` is the decoded piece's position on the sample timeline, in microseconds.
   */
  place(now: number, duration: number, timestamp: number): number | null {
    const position = timestamp / 1e6;
    let start = this.#next + (this.#previousEnd === null ? 0 : Math.max(0, position - this.#previousEnd));
    // Advance even for pieces dropped below, so that dropping a burst still lets the schedule catch up.
    this.#previousEnd = position + duration;
    this.fadeIn = false;
    this.fadeOut = false;
    if (!this.#started || start < now + this.#minLead) {
      if (this.#started) this.underruns++;
      start = now + this.#target;
      this.#started = true;
      this.#leads = [];
      this.#pending = null;
    } else if (start > now + this.#target + this.#maxAhead) {
      this.dropped++;
      this.#leads = [];
      this.#pending = 'fade-in';
      return null;
    } else if (this.#pending === 'trim') {
      // Left out on purpose: the next piece takes its place, fading in where this one would have begun.
      this.#pending = 'fade-in';
      this.dropped++;
      this.trimmed++;
      for (let i = 0; i < this.#leads.length; i++) this.#leads[i]! -= duration;
      return null;
    } else {
      if (this.#pending !== null) {
        if (this.#pending !== 'fade-in') {
          start += this.#pending.gap;
          for (let i = 0; i < this.#leads.length; i++) this.#leads[i]! += this.#pending.gap;
        }
        this.#pending = null;
        this.fadeIn = true;
      }
      this.#leads.push(start - now);
      if (this.#leads.length > LEAD_WINDOW) this.#leads.shift();
      this.#sinceSeam++;
      if (!this.fadeIn && this.#leads.length >= LEAD_MIN && this.#sinceSeam >= ADJUST_EVERY) {
        const lead = Math.max(...this.#leads);
        if (lead < this.#target - TOLERANCE_SEC) {
          this.#pending = { gap: Math.min(MAX_GAP_SEC, this.#target - lead) };
          this.stretched++;
        } else if (lead > this.#target + duration + TOLERANCE_SEC) this.#pending = 'trim';
        if (this.#pending !== null) {
          this.fadeOut = true;
          this.#sinceSeam = 0;
        }
      }
    }
    this.#next = start + duration;
    return start;
  }
}

/**
 * Where the sound should lag, ms: as long as a frame of the picture takes from arriving to being seen. That is the pacing
 * delay, plus the decoder's typical time, plus up to a refresh until the screen shows it; the sound card adds its own
 * output latency on its side, which is taken off (unknown or negative counts as 0). `marginMs` keeps a little cushion.
 */
export function audioTargetMs(o: { pacingMs: number; decodeMs: number; refreshMs: number; outputLatencySec?: number | undefined; baseLatencySec?: number | undefined; marginMs?: number }): number {
  const latency = typeof o.outputLatencySec === 'number' && o.outputLatencySec > 0 ? o.outputLatencySec : typeof o.baseLatencySec === 'number' && o.baseLatencySec > 0 ? o.baseLatencySec : 0;
  const finite = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
  return Math.max(0, finite(o.pacingMs) + finite(o.decodeMs) + finite(o.refreshMs) - latency * 1000 + (o.marginMs ?? 10));
}

/** The decoder's typical time from its slowest frame per second: the median of the last ten seconds. A rare slow frame does not move it. */
export class TypicalDecode {
  #values: number[] = [];

  push(decodeMaxMs: number): void {
    if (!(decodeMaxMs > 0)) return; // a second without frames says nothing
    this.#values.push(decodeMaxMs);
    if (this.#values.length > 10) this.#values.shift();
  }

  get ms(): number {
    if (this.#values.length === 0) return 0;
    const sorted = [...this.#values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
  }

  clear(): void {
    this.#values = [];
  }
}
