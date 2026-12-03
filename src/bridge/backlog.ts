// SPDX-License-Identifier: AGPL-3.0-only
//
// How much may wait on the way to the page before the bridge leaves pictures out.
//
// The limit used to be a number of bytes (1.5 MB): three seconds of picture at 4 Mbit/s, so on a line that was too
// narrow the delay grew to seconds before anything was done about it. What matters to the person is time, so the limit
// is a time: what waits may be worth about half a second of what the line has been carrying. Not less, because leaving
// a frame out is not free: every frame after it is lost up to the next key frame, and a key frame from a real console
// takes about 0.9 s to come (docs/stream-research.md). A line that stands still for a third of a second and then
// catches up is better waited for; tried on made-up lines, a quarter of a second turned every such moment into more
// than a second without a picture.
//
// What the line carries is measured from the queue itself: what was written plus what waited before, less what waits
// now, is what left. While nothing waits that is only the stream's own rate (the line may carry far more), which makes
// the limit half a second of the stream; as soon as something waits it is the line's rate. For the first second of a
// transport nothing is known yet, and a stream starts with its largest frame: until then the old limit holds.
//
// A key frame is several times a usual frame, and there is nothing better to send in its place: it may wait whole,
// whatever its size, and the time limit is for what comes behind it. Without that, a key frame larger than the limit
// would have the next frame left out, which asks for another key frame, and so on for ever.
//
// Over the data channel nothing waits in a queue: what is counted there is what was sent and not yet acknowledged,
// and on a line with a long way round that is a good deal even when all is well (the rate times the round trip). It is
// given on top of the limit, so that the limit stays what waits beyond the usual.
//
// Not known to this: what waits in the operating system's own buffer of a TCP connection, which a program cannot see.

/** What waits may be worth this much time of what the line carries. */
export const BACKLOG_TIME_MS = 500;
/** Never less than this, so that a few frames in a row on a line whose rate is not known yet are not left out. */
export const MIN_BACKLOG_BYTES = 128 * 1024;
/** Never more than this (the old limit), however fast the line. */
export const MAX_BACKLOG_BYTES = 1_500_000;
/** The first while of a transport, in which the rate is only being measured and the limit is MAX_BACKLOG_BYTES. */
export const BACKLOG_WARMUP_MS = 1000;
/** During a stall: the rate is not taken to be less than this. */
const MIN_DELIVERY_BYTES_PER_SECOND = 64 * 1024;
/** The rate is smoothed over about this long: one slow moment is not the line getting narrower. */
const RATE_SMOOTHING_MS = 500;

export class Backlog {
  #at: number | null = null;
  #since = 0;
  #leftSince = 0;
  #buffered = 0;
  #written = 0;
  #rate = MIN_DELIVERY_BYTES_PER_SECOND;
  /** Of the last key frame written: how much of it still waits, and how much waits in front of it. */
  #keyWaiting = 0;
  #beforeKey = 0;

  /** These bytes were handed to the transport. */
  wrote(bytes: number, keyFrame = false): void {
    if (keyFrame) {
      this.#beforeKey = this.#buffered + this.#written;
      this.#keyWaiting = bytes;
    }
    this.#written += bytes;
  }

  /** How long what waits now takes to leave, at the rate measured (ms). */
  drainMs(bufferedBytes: number): number {
    return (Math.max(0, bufferedBytes) * 1000) / this.#rate;
  }

  /**
   * This much waits now. True: too much, leave out what comes next. `flightMs`: how long a byte is counted as waiting
   * even when nothing is in the way (the round trip of a transport that counts until the acknowledgement; 0 for a queue).
   */
  sample(bufferedBytes: number, now: number, flightMs = 0): boolean {
    if (this.#at === null) {
      this.#at = now;
      this.#since = now;
      this.#buffered = bufferedBytes;
    } else if (now > this.#at) {
      const elapsed = now - this.#at;
      const available = this.#buffered + this.#written;
      const left = Math.max(0, available - bufferedBytes);
      // Counting what left, not what was written: a queue that grows is not a fast line.
      if (now - this.#since <= BACKLOG_WARMUP_MS) {
        // The first second: the plain average (a smoothed value would still be on its way up from nothing).
        this.#leftSince += left;
        this.#rate = Math.max(MIN_DELIVERY_BYTES_PER_SECOND, (this.#leftSince * 1000) / (now - this.#since));
      } else if (available > 0 || bufferedBytes > 0) {
        const weight = 1 - Math.exp(-elapsed / RATE_SMOOTHING_MS);
        this.#rate = Math.max(MIN_DELIVERY_BYTES_PER_SECOND, this.#rate + weight * ((left * 1000) / elapsed - this.#rate));
      }
      // What left was in front of the key frame first, then the key frame itself.
      const ofKey = Math.max(0, left - this.#beforeKey);
      this.#beforeKey = Math.max(0, this.#beforeKey - left);
      this.#keyWaiting = Math.max(0, this.#keyWaiting - ofKey);
      this.#at = now;
      this.#buffered = bufferedBytes;
      this.#written = 0;
    }
    if (bufferedBytes === 0) this.#keyWaiting = 0;
    if (now - this.#since < BACKLOG_WARMUP_MS) return bufferedBytes > MAX_BACKLOG_BYTES;
    const flight = (this.#rate * Math.max(0, flightMs)) / 1000;
    const budget = Math.min(MAX_BACKLOG_BYTES, Math.max(MIN_BACKLOG_BYTES, (this.#rate * BACKLOG_TIME_MS) / 1000) + this.#keyWaiting + flight);
    return bufferedBytes > budget;
  }
}
