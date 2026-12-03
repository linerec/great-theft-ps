// SPDX-License-Identifier: AGPL-3.0-only
//
// Video packets between the transport and the video receiver: handed on in the order of their packet numbers. A packet
// that overtook another waits in a queue of 64 until the one before it is there; a packet that does not come is given
// up after 16 ms, and what waited behind it goes on.
//
// Derived from chiaki-ng (AGPL-3.0-only with an OpenSSL exception): lib/src/takion.c (commit 43728af), the video half of
// takion_handle_packet_av(), takion_av_queue_flush_with_timeout() and takion_av_queues_next_timeout_ms(). In the
// reference these are part of the transport; they are a file of their own here so that the clock can be replaced and the
// waiting measured without a socket (test/videoreorder.test.ts). With `fecAware` off, every statement is the reference's.
//
// NOT in the reference, and off unless asked for (`fecAware`, the stream connection's tuning `fecAwareReorder`):
//
// The queue knows nothing of frames. One lost packet holds back everything behind it for the whole 16 ms, although the
// console sends parity (FEC) units with every frame and the frame processor rebuilds a frame from any `source units`
// of its units, in whatever slots they sit. So a frame that lost one unit is handed out a frame time late (16 ms is
// the frame time at 60 fps) with all it needs lying in the queue; and when the last parity unit of a frame is lost,
// it is the frame after, of which nothing is missing, that waits.
//
// With `fecAware` a gap at the head of the queue is given up at once when the frames it belongs to do not need what is
// missing. Which frames those are is read from the packets around the gap, taking the numbering as the reference
// takes it when it starts its queue at `packet index - unit index`: one packet number per unit, a frame's units in
// order, one frame after the other. With P the first packet waiting behind the gap:
//   - Missing packets that are units of P's frame (the unit numbers below P's) can be done without when the frame
//     processor will be able to finish that frame: the units of it handed on so far plus those waiting in the queue
//     are at least its source units (the frame processor's own flushPossible()), and the frame is one that FEC works
//     on (no more than 256 units in all: see frameprocessor.ts).
//   - Missing packets from before P's frame can be done without when they are exactly the rest of the frame handed on
//     last, P's frame is the one right after it, and that frame already got as many units as it has source units: the
//     video receiver has finished it, and what comes late is only counted.
//   Anything else (a frame of which nothing was seen may hide in the gap, the numbers do not fit, too few units yet)
//   waits as in the reference; the question is asked again with every packet that arrives.
// What that changes, and what it does not:
//   - Packets still go on in the order of their numbers, so frames still come out in order, and the receiver's rule
//     that the unit with the highest index ends its frame meets nothing that is still held back.
//   - A frame given up on early is one the frame processor can finish. Where it cannot, nothing changes: the wait, the
//     corrupt frame report and what follows are the reference's.
//   - A packet that was only late (reordered, not lost) and arrives after its gap was given up: the reference would
//     have waited and put the frame together without FEC; here the frame went out earlier, rebuilt, with the same
//     bytes. The late packet is not dropped as one before the head of the queue would be: while the reference would
//     still have been waiting for it and its frame is still the newest, it goes to the receiver, which only counts it
//     (the frame is flushed; frameprocessor.ts counts a unit that FEC had rebuilt, which the reference's would refuse).
//     So the units reported as lost to the console's congestion control stay what they were. Later than that it is
//     dropped here without a word, as the reference's queue drops it.
//   - The one case where the report differs: a late packet whose frame is no longer the newest when it arrives (the
//     next frame came hard on its heels) is dropped and counts as lost, where the reference, still holding the next
//     frame back, would have counted it. The receiver is never shown a packet of a frame it has left.
//   - Under loss so heavy that the reference's queue of 64 runs over while it waits for gap after gap, it throws
//     away packets that did arrive; waiting less, this throws away fewer. From there on the two see different packets.
//
// STATUS: checked only by this port's tests: the queue alone, and a console simulated on a clock of the test's own
// that sends frames cut into units with this port's FEC encoder, into the real video receiver. That a real console
// numbers its packets as assumed above, and what its losses look like, has NOT been seen: not run against a console.

import type { TakionAvPacket } from './av-packet.ts';
import { REORDER_QUEUE_DROP_STRATEGY, ReorderQueue } from './reorderqueue.ts';

export const TAKION_AV_VIDEO_REORDER_QUEUE_SIZE_EXP = 6; // => 64 entries
export const TAKION_AV_REORDER_TIMEOUT_US = 16000; // ~1 frame at 60fps

/** The most units a frame may have for the coding matrix to exist (fec-gf256.ts, cauchyOriginalCodingMatrix()). */
const FEC_UNITS_MAX = 256;

export interface VideoReorderOptions {
  /** The next packet in order. False when nothing more is wanted (the connection was closed from inside the callback). */
  deliver: (packet: TakionAvPacket) => boolean;
  /** Monotonic microseconds, never 0 (0 means "not waiting"). */
  nowUs: () => number;
  /** Give up a missing packet at once when its frame does not need it. See the header. Default off: the reference. */
  fecAware?: boolean;
}

/** What went on, in order, of the frame the newest packet handed on belongs to. */
interface FrameProgress {
  frameIndex: number;
  unitsTotal: number;
  unitsFec: number;
  /** Units of this frame handed on in order. */
  units: number;
  /** Unit index of the last of them. */
  unitIndex: number;
  /** False once a packet of the frame disagreed with the others about the frame: then nothing is concluded from it. */
  consistent: boolean;
}

/** A packet number given up early, and until when the reference would still have waited for it. */
interface GivenUp {
  seqNum: number;
  untilUs: number;
}

export class VideoReorder {
  /** May be changed at any time; it is read when a packet is missing. */
  fecAware: boolean;
  /** Gaps given up because the timeout ran out (the reference's way). */
  gapsTimedOut = 0;
  /** Times the queue was full and let go of its head, missing or not, to take a newer packet (the reference's way too). */
  gapsOverrun = 0;
  /** Gaps given up at once because their frames did not need them (only with fecAware). */
  gapsSkippedEarly = 0;
  /** Packets that came after their gap was given up early and were handed on to be counted (only with fecAware). */
  latePacketsCounted = 0;

  #deliver: (packet: TakionAvPacket) => boolean;
  #nowUs: () => number;
  #queue: ReorderQueue<TakionAvPacket> | null = null;
  #headWaitStartUs = 0;
  #headWaitSeqNum = 0;
  #newest: FrameProgress | null = null;
  #givenUp: GivenUp[] = [];

  constructor(opts: VideoReorderOptions) {
    this.#deliver = opts.deliver;
    this.#nowUs = opts.nowUs;
    this.fecAware = opts.fecAware ?? false;
  }

  /** The video half of takion_handle_packet_av(): queue the packet, then hand on what is in order. */
  push(packet: TakionAvPacket): void {
    if (!this.#queue) {
      let queueBegin = packet.packetIndex;
      if (packet.unitIndex > 0) queueBegin = (packet.packetIndex - packet.unitIndex) & 0xffff;
      this.#queue = ReorderQueue.init16<TakionAvPacket>(TAKION_AV_VIDEO_REORDER_QUEUE_SIZE_EXP, queueBegin);
      this.#queue.setDropStrategy(REORDER_QUEUE_DROP_STRATEGY.BEGIN);
      // takion_av_drop() only logs at debug level
      this.#headWaitStartUs = 0;
      this.#headWaitSeqNum = queueBegin;
    }

    if (this.#givenUp.length > 0 && this.#lateAfterEarlySkip(packet)) return;

    const begin = this.#queue.begin;
    this.#queue.push(packet.packetIndex, packet);
    if (this.#queue.begin !== begin) this.gapsOverrun++;
    this.flush();
  }

  /**
   * takion_av_queues_next_timeout_ms() in microseconds: how long until the missing packet at the head is given up
   * (0 when that is due), or null when nothing is being waited for.
   */
  remainingUs(): number | null {
    if (this.#headWaitStartUs === 0) return null;
    return Math.max(0, TAKION_AV_REORDER_TIMEOUT_US - (this.#nowUs() - this.#headWaitStartUs));
  }

  /**
   * takion_av_queue_flush_with_timeout(): pull and dispatch all in-order entries from the video queue. If the head
   * packet is missing, wait up to TAKION_AV_REORDER_TIMEOUT_US before skipping it, then retry. This handles WiFi
   * jitter without stalling on lost packets.
   */
  flush(): void {
    const queue = this.#queue;
    if (!queue) return;

    const now = this.#nowUs();
    let madeProgress = true;

    while (madeProgress) {
      madeProgress = false;

      for (let element = queue.pull(); element; element = queue.pull()) {
        madeProgress = true;
        this.#note(element.user);
        if (!this.#deliver(element.user)) return; // closed from inside the callback
      }

      if (madeProgress) this.#headWaitStartUs = 0;

      if (queue.count === 0) break;

      // Not in the reference: do not wait for packets that their frames can do without. See the header.
      if (this.fecAware) {
        const skipped = this.#gapNotNeeded(queue);
        if (skipped > 0) {
          // A packet given up here may only be late. Remember it for as long as the reference would have waited.
          const untilUs = (this.#headWaitStartUs !== 0 ? this.#headWaitStartUs : now) + TAKION_AV_REORDER_TIMEOUT_US;
          for (let i = 0; i < skipped; i++) this.#givenUp.push({ seqNum: queue.seqNumAdd(queue.begin, i), untilUs });
          queue.begin = queue.seqNumAdd(queue.begin, skipped);
          queue.count -= skipped;
          this.#headWaitStartUs = 0;
          this.gapsSkippedEarly++;
          madeProgress = true;
          continue;
        }
      }

      if (this.#headWaitStartUs !== 0 && queue.begin !== this.#headWaitSeqNum) {
        if (queue.seqNumGt(queue.begin, this.#headWaitSeqNum)) {
          // The missing head advanced within the same loss burst. Keep the
          // original timeout budget but track the new missing sequence.
          this.#headWaitSeqNum = queue.begin;
        } else {
          // A genuinely new gap appeared; start a fresh timeout window.
          this.#headWaitStartUs = now;
          this.#headWaitSeqNum = queue.begin;
          break;
        }
      }

      // Head slot is missing (packet lost or not yet arrived)
      if (this.#headWaitStartUs === 0) {
        this.#headWaitStartUs = now;
        this.#headWaitSeqNum = queue.begin;
        break;
      }

      if (now - this.#headWaitStartUs <= TAKION_AV_REORDER_TIMEOUT_US) break;

      // Timeout exceeded: skip directly to the first buffered packet so startup
      // and burst reordering only pay a single timeout.
      let skipped = 0;
      while (skipped < queue.count) {
        if (queue.peek(skipped)) break;
        skipped++;
      }
      if (skipped >= queue.count) break;

      queue.begin = queue.seqNumAdd(queue.begin, skipped);
      queue.count -= skipped;
      this.#headWaitStartUs = 0;
      this.gapsTimedOut++;
      madeProgress = true;
    }
  }

  /** Keeps count of the units of the newest frame that went on in order. Only the early skip reads it. */
  #note(packet: TakionAvPacket): void {
    let f = this.#newest;
    if (f === null || f.frameIndex !== packet.frameIndex) {
      f = { frameIndex: packet.frameIndex, unitsTotal: packet.unitsInFrameTotal, unitsFec: packet.unitsInFrameFec, units: 0, unitIndex: -1, consistent: true };
      this.#newest = f;
    } else if (packet.unitsInFrameTotal !== f.unitsTotal || packet.unitsInFrameFec !== f.unitsFec || packet.unitIndex <= f.unitIndex) {
      f.consistent = false;
    }
    f.units++;
    f.unitIndex = packet.unitIndex;
  }

  /**
   * The head of the queue is missing. How many missing packets, up to the first one that waits, can be given up now
   * because the frames they belong to do not need them; 0 when that cannot be said (yet). The rule is in the header.
   */
  #gapNotNeeded(queue: ReorderQueue<TakionAvPacket>): number {
    let gap = 1;
    let first: TakionAvPacket | null = null;
    for (; gap < queue.count; gap++) {
      const element = queue.peek(gap);
      if (element) {
        first = element.user;
        break;
      }
    }
    if (first === null) return 0;

    const unitsTotal = first.unitsInFrameTotal;
    const unitsFec = first.unitsInFrameFec;
    const unitsSource = unitsTotal - unitsFec;
    if (unitsSource < 1 || first.unitIndex >= unitsTotal) return 0;

    const newest = this.#newest;
    // Of the missing packets, those that are units of the first waiting packet's frame, and those from before it.
    const missingHere = Math.min(gap, first.unitIndex);
    const missingBefore = gap - missingHere;
    let have = 0;

    if (missingBefore > 0) {
      // They must be the rest of the frame handed on last and nothing else: a whole frame hiding in the gap is not
      // one anybody can say is complete. And that frame must be finished without them.
      if (newest === null || !newest.consistent) return 0;
      if (first.frameIndex !== ((newest.frameIndex + 1) & 0xffff)) return 0;
      if (missingBefore !== newest.unitsTotal - 1 - newest.unitIndex) return 0;
      if (newest.units < newest.unitsTotal - newest.unitsFec) return 0;
    } else if (newest !== null && newest.frameIndex === first.frameIndex) {
      // The gap lies between the unit handed on last and the first one waiting, in one frame.
      if (!newest.consistent || newest.unitsTotal !== unitsTotal || newest.unitsFec !== unitsFec) return 0;
      if (gap !== first.unitIndex - newest.unitIndex - 1) return 0;
      have = newest.units;
    }
    // else: the gap is the units right before `first` in its frame, of which nothing went on yet (the start of the
    // stream, or its earlier units were given up before).

    if (missingHere > 0 && have < unitsSource) {
      // The frame processor has to finish this frame from what is here. With more units than the coding matrix has
      // room for it cannot rebuild anything. (A frame without parity units needs no check of its own: with a unit
      // missing it never has as many units as it has source units.)
      if (unitsTotal > FEC_UNITS_MAX) return 0;
      let need = unitsSource - have;
      for (let i = gap; i < queue.count && need > 0; i++) {
        const unitIndex = first.unitIndex + (i - gap);
        if (unitIndex >= unitsTotal) break;
        const element = queue.peek(i);
        if (!element) continue;
        const p = element.user;
        // A packet where a unit of this frame must be that is not that unit: the numbering is not what the rule
        // assumes, so leave this gap to the timeout.
        if (p.frameIndex !== first.frameIndex || p.unitIndex !== unitIndex || p.unitsInFrameTotal !== unitsTotal || p.unitsInFrameFec !== unitsFec) return 0;
        need--;
      }
      if (need > 0) return 0;
    }
    return gap;
  }

  /**
   * A packet arrives whose number was given up early. True when it was dealt with here. While the reference would
   * still have been waiting for it and its frame is the newest one, it goes on to the receiver, which has flushed that
   * frame and only counts the unit; otherwise it is left to the queue, which drops what is before its head.
   */
  #lateAfterEarlySkip(packet: TakionAvPacket): boolean {
    const now = this.#nowUs();
    this.#givenUp = this.#givenUp.filter((g) => now <= g.untilUs);
    const at = this.#givenUp.findIndex((g) => g.seqNum === packet.packetIndex);
    if (at < 0) return false;
    this.#givenUp.splice(at, 1);
    if (this.#newest === null || this.#newest.frameIndex !== packet.frameIndex) return false;
    this.latePacketsCounted++;
    this.#deliver(packet);
    return true;
  }
}
