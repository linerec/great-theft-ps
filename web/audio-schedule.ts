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

export interface SchedulerOptions {
  /** How far ahead of "now" the first piece is placed, and what a restart after a gap goes back to. Seconds. */
  targetDelaySec: number;
  /** Pieces that would start more than this beyond the target are dropped. Seconds. Default 0.06. */
  maxAheadSec?: number;
  /** A piece placed closer to "now" than this counts as late (the card needs a moment to take it). Seconds. Default 0.005. */
  minLeadSec?: number;
}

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

  constructor(o: SchedulerOptions) {
    this.#target = o.targetDelaySec;
    this.#maxAhead = o.maxAheadSec ?? 0.06;
    this.#minLead = o.minLeadSec ?? 0.005;
  }

  get targetDelaySec(): number {
    return this.#target;
  }

  /** The delay the sound will be played at from now on. A lower one is reached by dropping pieces, a higher one at the next gap. */
  setTarget(sec: number): void {
    this.#target = sec;
  }

  /** Forget the schedule: the next piece is placed afresh (after a pause, a hidden tab, a new connection). */
  reset(): void {
    this.#started = false;
    this.#next = 0;
    this.#previousEnd = null;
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
    if (!this.#started || start < now + this.#minLead) {
      if (this.#started) this.underruns++;
      start = now + this.#target;
      this.#started = true;
    } else if (start > now + this.#target + this.#maxAhead) {
      this.dropped++;
      return null;
    }
    this.#next = start + duration;
    return start;
  }
}
