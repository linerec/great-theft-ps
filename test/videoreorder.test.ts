// SPDX-License-Identifier: AGPL-3.0-only
//
// The order of video packets (src/console/videoreorder.ts), and what waiting for a lost packet costs.
//
// Part 1 is a simulation: a console that sends frames at 60 or 30 a second, each cut into source units and FEC units
// (this port's encoder, test/frameprocessor.test-helpers.ts), one packet per unit; a line that loses or delays chosen
// packets; and at the other end the real reorder queue and the real video receiver. The clock is the test's own, in
// microseconds, and the queue's timer is armed the way takion.ts arms it (rounded up to whole milliseconds, armed again
// after every packet), so the times measured are the best a real timer could do. Each case runs twice: as the
// reference does it, and with `fecAware`.
// Part 2 pins the rule itself with packets made by hand.
//
// STATUS: written for this port; chiaki-ng has no test for this. The simulated console numbers its packets the way
// the reference's receiving code implies (one number per unit, frames one after another) and sends a frame's packets
// 0.1 ms apart, which is a guess: how a real console spaces them, and how many FEC units it adds, has not been seen.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { TakionAvPacket } from '../src/console/av-packet.ts';
import { PacketStats } from '../src/console/packetstats.ts';
import { VideoReceiver } from '../src/console/videoreceiver.ts';
import { TAKION_AV_REORDER_TIMEOUT_US, VideoReorder } from '../src/console/videoreorder.ts';
import { makePacket, packetizeFrame, prng, randomBytes } from './frameprocessor.test-helpers.ts';

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s.replace(/\s+/g, ''), 'hex'));

// A stream header and the first bytes of an I and a P slice, from chiaki-ng test/bitstream.c (as in
// test/videoreceiver.test.ts), so that the receiver's check of reference frames has something to read.
const H264_HEADER = hex('00 00 00 01 67 4d 40 32 91 8a 01 e0 08 9f 97 01 6a 02 02 02 80 00 03 e9 00 01 d4 c0 44 d0 f1 f1 50 00 00 00 01 68 ee 3c 80');
const H264_I = hex('00 00 00 01 65 88 80 82 1f 00 49 ee 03 29 ff f8 7f 88 46 44 77 17 e7 6d b3 ad 38 19 74 5a f1 51');
const H264_P = hex('00 00 00 01 41 9a 04 44 3f 41 5b f4 65 b4 3e 1a d3 a0 28 1f 83 63 0e c2 fc 9d 7a c7 c4 7d f9 18');

const T0_US = 1_000_000;
/** Time between two packets of a frame as the simulated console sends them. */
const PACKET_GAP_US = 100;

interface Shape {
  unitSize: number;
  sourceUnits: number;
  fecUnits: number;
}
/** The frames of test/videoreceiver.test.ts: 5 source units and 2 FEC units. */
const SMALL: Shape = { unitSize: 100, sourceUnits: 5, fecUnits: 2 };
/** Nearer to a 1080p frame at 60 a second and 15 Mbit/s: 24 units of 1400 bytes. The 4 FEC units are a guess. */
const LARGE: Shape = { unitSize: 1400, sourceUnits: 24, fecUnits: 4 };

interface SimFrame {
  index: number;
  bytes: Uint8Array;
  packets: TakionAvPacket[];
}

/** A stream: an I frame, then P frames each referring to the one before. Packet numbers run on from frame to frame. */
function makeStream(count: number, shape: Shape, seed: number, firstFrameIndex = 0, firstPacketIndex = 0): SimFrame[] {
  const rnd = prng(seed);
  let packetIndex = firstPacketIndex;
  return Array.from({ length: count }, (_, i) => {
    const head = i === 0 ? H264_I : H264_P;
    const bytes = new Uint8Array((shape.unitSize - 2) * (shape.sourceUnits - 1) + 60);
    bytes.set(head);
    bytes.set(randomBytes(rnd, bytes.length - head.length), head.length);
    const index = (firstFrameIndex + i) & 0xffff;
    const packets = packetizeFrame(bytes, { frameIndex: index, unitSize: shape.unitSize, fecUnits: shape.fecUnits });
    for (const p of packets) p.packetIndex = packetIndex++ & 0xffff;
    return { index, bytes, packets };
  });
}

/** What the line does to unit `unit` of the `frame`th frame: null loses it, a number delays it by so many µs. */
type Fate = (frame: number, unit: number) => number | null;
const lose = (...lost: Array<[frame: number, unit: number]>): Fate => (f, u) => (lost.some(([lf, lu]) => lf === f && lu === u) ? null : 0);

interface SimResult {
  /** Everything that came out, with its time: `frame:3`, `corrupt:3-3`. */
  log: Array<{ us: number; what: string }>;
  /** When each frame was handed out, by its position in the stream. */
  outUs: Map<number, number>;
  /** How long after the moment its frame could first be put together (as many units arrived as it has source units). */
  lateUs: Map<number, number>;
  /** The frames (by position) that were rebuilt with FEC units. */
  fecRecovered: number[];
  /** What the congestion report to the console would say. The last frame of a stream is never counted (see below). */
  stats: { received: bigint; lost: bigint };
  reorder: VideoReorder;
  receiverLog: string[];
}

function simulate(frames: SimFrame[], fps: number, fate: Fate, fecAware: boolean): SimResult {
  let nowUs = T0_US;
  const log: SimResult['log'] = [];
  const outUs = new Map<number, number>();
  const fecRecovered: number[] = [];
  const receiverLog: string[] = [];
  const position = new Map(frames.map((f, i) => [f.index, i]));
  const packetStats = new PacketStats();
  let newestOut = -1;
  const receiver = new VideoReceiver({
    codec: 'h264',
    packetStats,
    now: () => Math.floor(nowUs / 1000),
    log: (line) => receiverLog.push(line),
    onFrame: (frame, info) => {
      if (info.isHeader) return;
      const at = position.get(info.frameIndex)!;
      assert.deepEqual(Uint8Array.from(frame), frames[at]!.bytes, `frame ${info.frameIndex} comes out byte for byte`);
      assert.ok(at > newestOut, `frame ${info.frameIndex} comes out once, after the frames before it`);
      newestOut = at;
      outUs.set(at, nowUs);
      if (info.fecRecovered) fecRecovered.push(at);
      log.push({ us: nowUs, what: `frame:${info.frameIndex}` });
    },
    onCorruptFrames: (start, end) => {
      log.push({ us: nowUs, what: `corrupt:${start}-${end}` });
    },
  });
  receiver.streamInfo([{ width: 1920, height: 1080, header: H264_HEADER }]);
  const reorder = new VideoReorder({
    nowUs: () => nowUs,
    fecAware,
    deliver: (packet) => {
      receiver.avPacket(packet);
      return true;
    },
  });

  // The line.
  const arrivals: Array<{ us: number; order: number; packet: TakionAvPacket }> = [];
  const completableUs = new Map<number, number>();
  for (const [f, frame] of frames.entries()) {
    const sentUs = T0_US + Math.round((f * 1_000_000) / fps);
    const times: number[] = [];
    for (const [u, packet] of frame.packets.entries()) {
      const delay = fate(f, u);
      if (delay !== null) {
        const us = sentUs + u * PACKET_GAP_US + delay;
        times.push(us);
        arrivals.push({ us, order: arrivals.length, packet });
      }
    }
    const sourceUnits = frame.packets[0]!.unitsInFrameTotal - frame.packets[0]!.unitsInFrameFec;
    times.sort((a, b) => a - b);
    if (times.length >= sourceUnits) completableUs.set(f, times[sourceUnits - 1]!);
  }
  arrivals.sort((a, b) => a.us - b.us || a.order - b.order);

  // takion.ts, armAvTimer(): after every packet and every timeout, the timer is set again, in whole milliseconds.
  // A timer that is due at once still fires a moment later (the wait ends only when MORE than the timeout has passed,
  // and on this clock no time passes by itself): 1 µs here, which is kinder than any real timer.
  let timerUs: number | null = null;
  const arm = (): void => {
    const remainingUs = reorder.remainingUs();
    timerUs = remainingUs === null ? null : nowUs + Math.max(1, Math.floor((remainingUs + 999) / 1000) * 1000);
  };
  let next = 0;
  while (next < arrivals.length || timerUs !== null) {
    const arrival = arrivals[next];
    if (timerUs !== null && (arrival === undefined || timerUs <= arrival.us)) {
      nowUs = timerUs;
      reorder.flush();
    } else {
      nowUs = arrival!.us;
      next++;
      reorder.push(arrival!.packet);
    }
    arm();
  }

  const lateUs = new Map<number, number>();
  for (const [f, us] of outUs) lateUs.set(f, us - completableUs.get(f)!);
  return { log, outUs, lateUs, fecRecovered, stats: packetStats.get(false), reorder, receiverLog };
}

const both = (frames: SimFrame[], fps: number, fate: Fate): { reference: SimResult; aware: SimResult } => ({
  reference: simulate(frames, fps, fate, false),
  aware: simulate(frames, fps, fate, true),
});
const ms = (us: number): number => Math.round(us / 10) / 100;
const order = (r: SimResult): string[] => r.log.map((e) => e.what);
const framesOut = (r: SimResult): number[] => [...r.outUs.keys()];
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
/** The receiver counts a frame's units when the next frame begins, so the last frame of a stream is never counted. */
const countedPackets = (frames: SimFrame[]): number => frames.slice(0, -1).reduce((n, f) => n + f.packets.length, 0);
const complaints = (r: SimResult): string[] => r.receiverLog.filter((l) => /old frame|could not|duplicate/i.test(l));

describe('video reorder, simulated at 60 and 30 frames a second: what one lost packet costs', () => {
  for (const fps of [60, 30]) {
    for (const [name, shape] of [['5+2 units', SMALL], ['24+4 units', LARGE]] as const) {
      it(`${fps} fps, ${name}: a lost source unit holds its frame for the timeout in the reference; with fecAware it is not held`, () => {
        const frames = makeStream(8, shape, 7);
        const { reference, aware } = both(frames, fps, lose([3, 2]));

        // The reference: frame 3 could be put together when its first FEC unit came, and waits from when the gap was
        // seen until the timeout (or, a little earlier, until the first packet of the next frame finds the time is up).
        assert.deepEqual(framesOut(reference), range(8));
        assert.deepEqual(reference.fecRecovered, [3]);
        assert.ok(reference.lateUs.get(3)! >= 13_000 && reference.lateUs.get(3)! <= 17_000, `the reference is ${ms(reference.lateUs.get(3)!)} ms late`);
        assert.equal(reference.reorder.gapsTimedOut, 1);
        for (const f of [0, 1, 2, 4, 5, 6, 7]) assert.equal(reference.lateUs.get(f), 0, `frame ${f} is not held in the reference`);

        // fecAware: every frame at the moment it can be put together, the same frames, the same bytes (checked in simulate()).
        assert.deepEqual(framesOut(aware), range(8));
        assert.deepEqual(aware.fecRecovered, [3]);
        for (const f of range(8)) assert.equal(aware.lateUs.get(f), 0, `frame ${f} is not held with fecAware`);
        assert.equal(aware.reorder.gapsSkippedEarly, 1);
        assert.equal(aware.reorder.gapsTimedOut, 0);

        // Nothing but times differs: the same things come out in the same order, and the console is told the same loss.
        assert.deepEqual(order(aware), order(reference));
        assert.deepEqual(aware.stats, reference.stats);
        assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames) - 1), lost: 1n });
      });
    }

    it(`${fps} fps: when the last FEC unit of a frame is lost, the reference holds the NEXT frame, of which nothing is missing`, () => {
      const frames = makeStream(8, SMALL, 8);
      const { reference, aware } = both(frames, fps, lose([3, 6]));

      assert.deepEqual(framesOut(reference), range(8));
      assert.deepEqual(reference.fecRecovered, [], 'no frame needed FEC');
      assert.equal(reference.lateUs.get(3), 0);
      // The gap is seen when frame 4's first packet arrives, and the wait starts there.
      assert.ok(reference.lateUs.get(4)! >= 15_000 && reference.lateUs.get(4)! <= 17_000, `the reference holds frame 4 for ${ms(reference.lateUs.get(4)!)} ms`);

      assert.deepEqual(framesOut(aware), range(8));
      for (const f of range(8)) assert.equal(aware.lateUs.get(f), 0, `frame ${f}`);
      assert.deepEqual(aware.fecRecovered, []);
      assert.deepEqual(order(aware), order(reference));
      assert.deepEqual(aware.stats, reference.stats);
      assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames) - 1), lost: 1n });
    });
  }

  it('60 fps: a lost FEC unit in the middle costs nothing either way (the frame is out, and the wait ends before the next one)', () => {
    const frames = makeStream(6, SMALL, 9);
    const { reference, aware } = both(frames, 60, lose([2, 5]));
    for (const r of [reference, aware]) for (const f of range(6)) assert.equal(r.lateUs.get(f), 0);
    assert.equal(reference.reorder.gapsTimedOut, 1);
    assert.equal(aware.reorder.gapsSkippedEarly, 1);
    assert.deepEqual(aware.stats, reference.stats);
  });

  it('a loss in every frame: with fecAware no frame is held, in the reference every one is', () => {
    const frames = makeStream(30, LARGE, 10);
    const fate: Fate = (f, u) => (u === (f * 5) % 24 ? null : 0);
    const { reference, aware } = both(frames, 60, fate);
    assert.deepEqual(framesOut(reference), range(30));
    assert.deepEqual(framesOut(aware), range(30));
    for (const f of range(30)) assert.equal(aware.lateUs.get(f), 0, `frame ${f}`);
    assert.ok(range(30).every((f) => reference.lateUs.get(f)! >= 13_000), 'the reference holds each frame until the next one pushes it out');
    assert.deepEqual(order(aware), order(reference));
    assert.deepEqual(aware.stats, reference.stats);
  });
});

describe('video reorder, simulated: packets that are late, not lost', () => {
  it('two neighbours swapped: nothing is given up, nothing differs', () => {
    const frames = makeStream(6, SMALL, 11);
    // Unit 2 of frame 2 arrives 150 µs late: after unit 3, before the FEC units.
    const { reference, aware } = both(frames, 60, (f, u) => (f === 2 && u === 2 ? 150 : 0));
    assert.deepEqual(aware.log, reference.log, 'the same things at the same times');
    assert.equal(aware.reorder.gapsSkippedEarly, 0);
    assert.deepEqual(aware.fecRecovered, []);
    assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames)), lost: 0n });
  });

  it('a unit 2 ms late, after the FEC units: the frame is not later than in the reference, and the unit is still counted as received', () => {
    const frames = makeStream(6, SMALL, 12);
    const { reference, aware } = both(frames, 60, (f, u) => (f === 2 && u === 1 ? 2000 : 0));

    // The reference waits the 2 ms and needs no FEC.
    assert.deepEqual(reference.fecRecovered, []);
    assert.equal(reference.outUs.get(2), T0_US + Math.round(2_000_000 / 60) + 1 * PACKET_GAP_US + 2000);
    // fecAware hands the frame out when the first FEC unit is there, rebuilt, with the same bytes.
    assert.deepEqual(aware.fecRecovered, [2]);
    assert.equal(aware.lateUs.get(2), 0);
    assert.ok(aware.outUs.get(2)! < reference.outUs.get(2)!);
    for (const f of [0, 1, 3, 4, 5]) assert.equal(aware.outUs.get(f), reference.outUs.get(f), `frame ${f}`);

    // The late unit reaches the receiver, which counts it and does nothing else with it.
    assert.equal(aware.reorder.latePacketsCounted, 1);
    assert.deepEqual(order(aware), order(reference), 'no corrupt frame report, nothing twice');
    assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames)), lost: 0n });
    assert.deepEqual(aware.stats, reference.stats);
    assert.deepEqual(complaints(aware), []);
  });

  it('a FEC unit that is 2 ms late behind a frame that was complete is counted too', () => {
    const frames = makeStream(6, SMALL, 22);
    const { reference, aware } = both(frames, 60, (f, u) => (f === 2 && u === 5 ? 2000 : 0));
    assert.equal(aware.reorder.gapsSkippedEarly, 1);
    assert.equal(aware.reorder.latePacketsCounted, 1);
    assert.deepEqual(aware.log, reference.log);
    assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames)), lost: 0n });
    assert.deepEqual(complaints(aware), []);
  });

  it('a unit that comes later than the reference would have waited is dropped, and counted as lost, in both', () => {
    const frames = makeStream(6, SMALL, 13);
    // 20 ms late: after the timeout, before the next frame begins.
    const { reference, aware } = both(frames, 30, (f, u) => (f === 2 && u === 1 ? 20_000 : 0));
    assert.equal(aware.reorder.latePacketsCounted, 0);
    assert.deepEqual(order(aware), order(reference));
    assert.deepEqual(reference.stats, { received: BigInt(countedPackets(frames) - 1), lost: 1n });
    assert.deepEqual(aware.stats, reference.stats);
    assert.deepEqual(complaints(aware), []);
  });

  it('a unit that comes when the next frame has begun never reaches the receiver, and is counted as lost', () => {
    // Frame 2 is held up on the line and arrives 1 ms before frame 3. Its unit 1 comes another 1.4 ms later: inside
    // the time the reference would wait, but frame 3 is the newest by then.
    const frames = makeStream(6, SMALL, 14);
    const frameUs = Math.round(1_000_000 / 30);
    const fate: Fate = (f, u) => (f === 2 && u === 1 ? frameUs + 400 : f === 2 ? frameUs - 1000 : 0);
    const { reference, aware } = both(frames, 30, fate);
    assert.deepEqual(framesOut(aware), range(6));
    assert.deepEqual(order(aware), order(reference));
    assert.equal(aware.reorder.gapsSkippedEarly, 1);
    assert.equal(aware.reorder.latePacketsCounted, 0);
    assert.deepEqual(complaints(aware), [], 'the receiver is not shown a packet of a frame it has left');
    // This is the one place where the count differs: the reference holds frame 3 back and counts the late unit.
    assert.deepEqual(reference.stats, { received: BigInt(countedPackets(frames)), lost: 0n });
    assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames) - 1), lost: 1n });
    assert.ok(aware.outUs.get(3)! < reference.outUs.get(3)!);
  });
});

describe('video reorder, simulated: where FEC cannot help, fecAware changes nothing', () => {
  it('more units lost than FEC can rebuild: the same wait, the same corrupt frame report, at the same times', () => {
    const frames = makeStream(8, SMALL, 15);
    const { reference, aware } = both(frames, 60, lose([3, 1], [3, 2], [3, 4]));
    assert.deepEqual(aware.log, reference.log);
    assert.equal(aware.reorder.gapsSkippedEarly, 0);
    assert.ok(aware.reorder.gapsTimedOut >= 1);
    assert.ok(!aware.outUs.has(3), 'frame 3 is lost');
    assert.ok(order(aware).includes('corrupt:3-3'));
    // The P frames after it refer to a frame that was not shown: the receiver drops them, as before.
    assert.deepEqual(framesOut(aware), [0, 1, 2]);
    assert.deepEqual(aware.stats, reference.stats);
  });

  it('a whole frame lost: the gap is not given up early, because nobody can say that frame was complete', () => {
    const frames = makeStream(8, SMALL, 16);
    const { reference, aware } = both(frames, 60, (f) => (f === 3 ? null : 0));
    assert.deepEqual(aware.log, reference.log);
    assert.equal(aware.reorder.gapsSkippedEarly, 0);
    assert.equal(aware.reorder.gapsTimedOut, 1);
    assert.ok(order(aware).includes('corrupt:3-3'));
  });

  it('a burst that takes the end of a frame that was not complete and the start of the next: as the reference', () => {
    const frames = makeStream(8, SMALL, 17);
    // Frame 3 keeps units 0 to 3 (one short of its 5 source units); frame 4 loses its first unit.
    const { reference, aware } = both(frames, 60, lose([3, 4], [3, 5], [3, 6], [4, 0]));
    assert.deepEqual(aware.log, reference.log);
    assert.equal(aware.reorder.gapsSkippedEarly, 0);
    assert.ok(!aware.outUs.has(3));
  });
});

describe('video reorder, simulated: bursts and the wrap of the 16 bit numbers', () => {
  it('a burst across two frames that both can do without it: the last FEC unit of one, the first two units of the next', () => {
    const frames = makeStream(8, SMALL, 18);
    const { reference, aware } = both(frames, 60, lose([3, 6], [4, 0], [4, 1]));

    assert.deepEqual(framesOut(reference), range(8));
    assert.ok(reference.lateUs.get(4)! >= 15_000, `the reference holds frame 4 for ${ms(reference.lateUs.get(4)!)} ms`);

    assert.deepEqual(framesOut(aware), range(8));
    for (const f of range(8)) assert.equal(aware.lateUs.get(f), 0, `frame ${f}`);
    assert.deepEqual(aware.fecRecovered, [4]);
    assert.equal(aware.reorder.gapsTimedOut, 0);
    assert.deepEqual(order(aware), order(reference));
    assert.deepEqual(aware.stats, reference.stats);
    assert.deepEqual(aware.stats, { received: BigInt(countedPackets(frames) - 3), lost: 3n });
  });

  it('a burst across two frames, the first of them rebuilt as well: neither is held', () => {
    const frames = makeStream(8, SMALL, 19);
    // Frame 3 loses its last source unit and its last FEC unit (5 of 7 left), frame 4 its first unit.
    const { reference, aware } = both(frames, 60, lose([3, 4], [3, 6], [4, 0]));
    assert.deepEqual(framesOut(aware), range(8));
    for (const f of range(8)) assert.equal(aware.lateUs.get(f), 0, `frame ${f}`);
    assert.deepEqual(aware.fecRecovered, [3, 4]);
    assert.deepEqual(order(aware), order(reference));
    assert.deepEqual(aware.stats, reference.stats);
    assert.ok(reference.lateUs.get(3)! >= 15_000);
  });

  it('packet numbers and frame numbers wrap from 65535 to 0 in the middle of a loss', () => {
    // The third frame of the stream is frame 65535 and holds packets 65530 to 65535 and 0; the fourth is frame 0.
    const frames = makeStream(8, SMALL, 20, 0xfffd, 0xfffa - 2 * 7);
    assert.equal(frames[2]!.index, 0xffff);
    assert.deepEqual(frames[2]!.packets.map((p) => p.packetIndex), [0xfffa, 0xfffb, 0xfffc, 0xfffd, 0xfffe, 0xffff, 0]);
    for (const lost of [[[2, 4]], [[2, 5]], [[2, 6], [3, 0]], [[2, 6]], [[3, 0]]] as Array<Array<[number, number]>>) {
      const { reference, aware } = both(frames, 60, lose(...lost));
      const what = `lost ${JSON.stringify(lost)}`;
      assert.deepEqual(framesOut(aware), range(8), what);
      for (const f of range(8)) assert.equal(aware.lateUs.get(f), 0, `${what}, frame ${f}`);
      assert.equal(aware.reorder.gapsSkippedEarly, 1, what);
      assert.equal(aware.reorder.gapsTimedOut, 0, what);
      assert.equal(reference.reorder.gapsTimedOut, 1, what);
      assert.deepEqual(order(aware), order(reference), what);
      assert.deepEqual(aware.stats, reference.stats, what);
    }
  });

  it('a frame of more units than the queue holds: the gap is given up when enough units are there or the queue is full, as before', () => {
    // 100 source units and 10 FEC units; the queue holds 64 packets.
    const shape: Shape = { unitSize: 200, sourceUnits: 100, fecUnits: 10 };
    const frames = makeStream(4, shape, 21);
    for (const unit of [3, 60, 99, 105]) {
      const { reference, aware } = both(frames, 60, lose([1, unit]));
      assert.deepEqual(framesOut(aware), range(4), `unit ${unit}`);
      assert.deepEqual(order(aware), order(reference), `unit ${unit}`);
      assert.deepEqual(aware.stats, reference.stats, `unit ${unit}`);
      for (const f of range(4)) assert.ok(aware.outUs.get(f)! <= reference.outUs.get(f)!, `unit ${unit}, frame ${f}`);
    }
    // Unit 3 lost: 3 units went on and the queue cannot hold the 97 more that are needed. It runs over, as in the reference.
    const early = both(frames, 60, lose([1, 3]));
    assert.deepEqual([early.aware.reorder.gapsSkippedEarly, early.aware.reorder.gapsOverrun, early.reference.reorder.gapsOverrun], [0, 1, 1]);
    assert.deepEqual(early.aware.log, early.reference.log);
    // Unit 60 lost: 60 units went on, 40 more are enough.
    const middle = both(frames, 60, lose([1, 60]));
    assert.equal(middle.aware.lateUs.get(1), 0);
    assert.ok(middle.reference.lateUs.get(1)! > 5000);
  });
});

describe('video reorder, simulated: many random lines', () => {
  it('fecAware shows every frame the reference shows, none of them later, and reports the same', () => {
    let compared = 0;
    let heldInReference = 0;
    let heldWithFecAware = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = prng(seed * 7919);
      const shape = seed % 3 === 0 ? LARGE : SMALL;
      const fps = seed % 2 === 0 ? 60 : 30;
      const frames = makeStream(24, shape, seed, (rnd() % 2) * 0xfff0, rnd() & 0xffff);
      // Some packets lost (alone and in bursts), some up to 12 ms late: less than the reference waits, and less
      // than a frame time, so that a late packet never meets the next frame.
      const lossRate = [0, 0.01, 0.05, 0.15][seed % 4]!;
      const lateRate = [0, 0.02, 0.1][seed % 3]!;
      const fates = frames.map((f) => f.packets.map(() => 0 as number | null));
      let burst = 0;
      for (const frame of fates) {
        for (let u = 0; u < frame.length; u++) {
          const r = (rnd() % 10_000) / 10_000;
          if (burst > 0) {
            frame[u] = null;
            burst--;
          } else if (r < lossRate) {
            frame[u] = null;
            if (rnd() % 4 === 0) burst = 1 + (rnd() % 4);
          } else if (r < lossRate + lateRate) {
            frame[u] = rnd() % 12_000;
          }
        }
      }
      const { reference, aware } = both(frames, fps, (f, u) => fates[f]![u]!);
      const what = `seed ${seed}`;

      // Always: no frame is lost or made later by fecAware, and it never counts fewer units as received.
      for (const [f, us] of reference.outUs) assert.ok(aware.outUs.has(f) && aware.outUs.get(f)! <= us, `${what}: frame ${f} comes out, and not later`);
      assert.ok(aware.stats.received >= reference.stats.received, `${what}: not fewer units counted as received`);
      assert.deepEqual(complaints(aware).filter((l) => /old frame/i.test(l)), [], `${what}: the receiver is not shown packets of frames it has left`);

      // Under heavy loss the queue of 64 runs over while the reference waits for one gap after another, and packets
      // that did arrive are thrown away; fecAware waits less, so it throws away fewer, and from there the two see
      // different packets. Where the queue did not run over, everything but the times must be the same.
      if (reference.reorder.gapsOverrun > 0 || aware.reorder.gapsOverrun > 0) continue;
      compared++;
      assert.deepEqual(order(aware), order(reference), `${what}: the same frames and corrupt frame reports, in the same order`);
      assert.deepEqual(aware.stats, reference.stats, `${what}: the same units counted as received and lost`);
      heldInReference += [...reference.lateUs.values()].filter((us) => us > 1000).length;
      heldWithFecAware += [...aware.lateUs.values()].filter((us) => us > 1000).length;
    }
    // The cases must have had something to show, or the comparison above says nothing.
    assert.ok(compared >= 100, `${compared} cases compared in full`);
    assert.ok(heldInReference > 200, `the reference held ${heldInReference} frames`);
    assert.ok(heldWithFecAware < heldInReference / 2, `fecAware held ${heldWithFecAware} of them`);
  });
});

// ====================================================================================================================
// 2. The rule, with packets made by hand
// ====================================================================================================================

interface Bench {
  reorder: VideoReorder;
  out: number[];
  clock: { us: number };
}
function bench(fecAware: boolean): Bench {
  const clock = { us: T0_US };
  const out: number[] = [];
  const reorder = new VideoReorder({
    fecAware,
    nowUs: () => clock.us,
    deliver: (p) => {
      out.push(p.packetIndex);
      return true;
    },
  });
  return { reorder, out, clock };
}
/** Unit `unitIndex` of a frame whose first unit has packet number `firstPacket`. */
const unit = (frameIndex: number, firstPacket: number, unitIndex: number, total = 7, fec = 2): TakionAvPacket =>
  makePacket({ packetIndex: (firstPacket + unitIndex) & 0xffff, frameIndex, unitIndex, unitsInFrameTotal: total, unitsInFrameFec: fec, data: new Uint8Array(8) });

describe('video reorder: the rule for giving a gap up early', () => {
  it('off by default: the reference waits for the timeout whatever lies in the queue', () => {
    const clock = { us: T0_US };
    const out: number[] = [];
    const reorder = new VideoReorder({ nowUs: () => clock.us, deliver: (p) => out.push(p.packetIndex) > 0 });
    assert.equal(reorder.fecAware, false);
    for (const u of [0, 1, 3, 4, 5, 6]) reorder.push(unit(0, 100, u));
    assert.deepEqual(out, [100, 101]);
    assert.equal(reorder.remainingUs(), TAKION_AV_REORDER_TIMEOUT_US);
    clock.us += TAKION_AV_REORDER_TIMEOUT_US;
    reorder.flush();
    assert.deepEqual(out, [100, 101], 'not yet: the reference gives up only after more than the timeout');
    assert.equal(reorder.remainingUs(), 0);
    clock.us += 1;
    reorder.flush();
    assert.deepEqual(out, [100, 101, 103, 104, 105, 106]);
    assert.equal(reorder.remainingUs(), null);
    assert.deepEqual([reorder.gapsTimedOut, reorder.gapsSkippedEarly, reorder.gapsOverrun], [1, 0, 0]);
  });

  it('gives the gap up at the packet that makes the frame complete, not before', () => {
    const b = bench(true);
    for (const u of [0, 1, 3, 4]) b.reorder.push(unit(0, 100, u));
    assert.deepEqual(b.out, [100, 101], '4 of 5 source units: wait');
    assert.equal(b.reorder.remainingUs(), TAKION_AV_REORDER_TIMEOUT_US);
    b.clock.us += 300;
    b.reorder.push(unit(0, 100, 5));
    assert.deepEqual(b.out, [100, 101, 103, 104, 105]);
    assert.equal(b.reorder.remainingUs(), null, 'nothing is waited for any more');
    assert.deepEqual([b.reorder.gapsTimedOut, b.reorder.gapsSkippedEarly], [0, 1]);
  });

  it('two gaps in one frame: both given up when the frame has enough, neither before', () => {
    const b = bench(true);
    for (const u of [0, 2, 4, 5]) b.reorder.push(unit(0, 100, u));
    assert.deepEqual(b.out, [100]);
    b.reorder.push(unit(0, 100, 6));
    assert.deepEqual(b.out, [100, 102, 104, 105, 106]);
    assert.equal(b.reorder.gapsSkippedEarly, 2);
  });

  it('a stream that is joined in the middle of a frame: the units before the first one seen are not waited for when the rest is enough', () => {
    const b = bench(true);
    for (const u of [2, 3, 4, 5]) b.reorder.push(unit(9, 100, u));
    assert.deepEqual(b.out, [], '4 units of a frame with 5 source units');
    b.reorder.push(unit(9, 100, 6));
    assert.deepEqual(b.out, [102, 103, 104, 105, 106]);
  });

  it('a frame without FEC units, and a frame of more than 256 units, cannot be rebuilt: wait', () => {
    const none = bench(true);
    for (const u of [0, 1, 3, 4, 5, 6]) none.reorder.push(unit(0, 100, u, 7, 0));
    assert.deepEqual(none.out, [100, 101]);

    const huge = bench(true);
    // 250 source units and 10 FEC units; units 0 to 229 went on, 230 is missing, 231 to 259 wait.
    for (let u = 0; u < 260; u++) if (u !== 230) huge.reorder.push(unit(0, 100, u, 260, 10));
    assert.equal(huge.out.length, 230);
    assert.equal(huge.reorder.gapsSkippedEarly, 0);

    // The same loss in a frame of 256 units is given up.
    const fits = bench(true);
    for (let u = 0; u < 256; u++) if (u !== 230) fits.reorder.push(unit(0, 100, u, 256, 10));
    assert.equal(fits.out.length, 255);
    assert.equal(fits.reorder.gapsSkippedEarly, 1);
  });

  it('missing packets after a frame that is complete are given up at once, in that frame and at the start of the next', () => {
    const b = bench(true);
    for (const u of [0, 1, 2, 3, 4]) b.reorder.push(unit(0, 100, u));
    b.reorder.push(unit(0, 100, 6)); // FEC unit 5 is missing
    assert.deepEqual(b.out, [100, 101, 102, 103, 104, 106]);
    for (const u of [0, 1, 2, 3, 4, 5]) b.reorder.push(unit(1, 107, u));
    b.reorder.push(unit(2, 114, 0)); // FEC unit 6 of frame 1 is missing
    assert.deepEqual(b.out.slice(6), [107, 108, 109, 110, 111, 112, 114]);
    assert.equal(b.reorder.gapsSkippedEarly, 2);
    assert.equal(b.reorder.remainingUs(), null);
  });

  it('missing packets after a frame that is NOT complete are waited for, whatever follows', () => {
    const b = bench(true);
    for (const u of [0, 1, 2, 3]) b.reorder.push(unit(0, 100, u));
    for (const u of [0, 1, 2, 3, 4, 5, 6]) b.reorder.push(unit(1, 107, u));
    assert.deepEqual(b.out, [100, 101, 102, 103]);
    assert.equal(b.reorder.gapsSkippedEarly, 0);
    // One of them arrives after all: then frame 0 is complete, and the two FEC units still missing are not needed.
    b.reorder.push(unit(0, 100, 4));
    assert.equal(b.out.length, 12);
    assert.equal(b.reorder.gapsSkippedEarly, 1);
  });

  it('a gap that may hide a whole frame, or does not fit the numbering, is left to the timeout', () => {
    // Frame 0 complete, frame 1 missing altogether, frame 2 there.
    const hidden = bench(true);
    for (let u = 0; u < 7; u++) hidden.reorder.push(unit(0, 100, u));
    for (let u = 0; u < 7; u++) hidden.reorder.push(unit(2, 114, u));
    assert.equal(hidden.out.length, 7);

    // The frame after next, with a gap exactly as long as the rest of the frame handed on last.
    const skippedFrame = bench(true);
    for (let u = 0; u < 5; u++) skippedFrame.reorder.push(unit(0, 100, u));
    for (let u = 0; u < 7; u++) skippedFrame.reorder.push(unit(2, 107, u));
    assert.equal(skippedFrame.out.length, 5);

    // The next frame, but the gap is longer than the rest of the frame before.
    const tooLong = bench(true);
    for (let u = 0; u < 6; u++) tooLong.reorder.push(unit(0, 100, u));
    for (let u = 0; u < 7; u++) tooLong.reorder.push(unit(1, 110, u));
    assert.equal(tooLong.out.length, 6);

    // A packet in the queue that is not the unit the numbering says it must be.
    const odd = bench(true);
    for (const u of [0, 1, 3, 4]) odd.reorder.push(unit(0, 100, u));
    odd.reorder.push(makePacket({ packetIndex: 105, frameIndex: 0, unitIndex: 6, unitsInFrameTotal: 7, unitsInFrameFec: 2, data: new Uint8Array(8) }));
    odd.reorder.push(unit(0, 100, 6));
    assert.deepEqual(odd.out, [100, 101]);

    // Units behind the gap whose unit numbers do not continue from the unit handed on last by as much as the gap is long.
    const jump = bench(true);
    for (const u of [0, 1]) jump.reorder.push(unit(0, 100, u));
    for (const u of [3, 4, 5]) jump.reorder.push(makePacket({ packetIndex: 101 + u, frameIndex: 0, unitIndex: u, unitsInFrameTotal: 7, unitsInFrameFec: 2, data: new Uint8Array(8) }));
    assert.deepEqual(jump.out, [100, 101]);

    // Units of one frame that do not agree about the frame.
    const disagree = bench(true);
    disagree.reorder.push(unit(0, 100, 0, 7, 2));
    disagree.reorder.push(unit(0, 100, 1, 8, 2));
    for (const u of [3, 4, 5, 6]) disagree.reorder.push(unit(0, 100, u, 7, 2));
    assert.deepEqual(disagree.out, [100, 101]);

    for (const b of [hidden, skippedFrame, tooLong, odd, jump, disagree]) {
      assert.equal(b.reorder.gapsSkippedEarly, 0);
      b.clock.us += TAKION_AV_REORDER_TIMEOUT_US + 1;
      b.reorder.flush();
      assert.equal(b.reorder.gapsTimedOut, 1, 'the timeout still ends the wait');
    }
  });

  it('a packet given up early that arrives: handed on while the reference would have waited and its frame is the newest; else dropped', () => {
    const b = bench(true);
    for (const u of [0, 1, 3, 4, 5]) b.reorder.push(unit(0, 100, u));
    assert.deepEqual(b.out, [100, 101, 103, 104, 105]);

    b.clock.us += 2000;
    b.reorder.push(unit(0, 100, 2));
    assert.deepEqual(b.out.slice(5), [102], 'late, to be counted');
    b.reorder.push(unit(0, 100, 2));
    assert.deepEqual(b.out.slice(5), [102], 'not twice');
    assert.equal(b.reorder.latePacketsCounted, 1);

    // Too late: the gap was seen at T0 (when unit 3 arrived), so the reference waits until T0 + 16 ms.
    const late = bench(true);
    for (const u of [0, 1, 3, 4, 5]) late.reorder.push(unit(0, 100, u));
    late.clock.us += TAKION_AV_REORDER_TIMEOUT_US + 1;
    late.reorder.push(unit(0, 100, 2));
    assert.equal(late.out.length, 5);
    assert.equal(late.reorder.latePacketsCounted, 0);

    // The time counts from when the gap was first seen, not from when it was given up: seen at T0, given up 10 ms
    // later, and the packet comes 7 ms after that.
    const waited = bench(true);
    for (const u of [0, 1, 3, 4]) waited.reorder.push(unit(0, 100, u));
    waited.clock.us += 10_000;
    waited.reorder.push(unit(0, 100, 5));
    assert.equal(waited.out.length, 5);
    waited.clock.us += 7000;
    waited.reorder.push(unit(0, 100, 2));
    assert.equal(waited.out.length, 5);
    assert.equal(waited.reorder.latePacketsCounted, 0);

    // In time, but the next frame has begun.
    const moved = bench(true);
    for (const u of [0, 1, 3, 4, 5, 6]) moved.reorder.push(unit(0, 100, u));
    moved.reorder.push(unit(1, 107, 0));
    moved.clock.us += 2000;
    moved.reorder.push(unit(0, 100, 2));
    assert.deepEqual(moved.out, [100, 101, 103, 104, 105, 106, 107]);
    assert.equal(moved.reorder.latePacketsCounted, 0);
  });

  it('fecAware can be switched while the stream runs', () => {
    const b = bench(false);
    for (const u of [0, 1, 3, 4, 5, 6]) b.reorder.push(unit(0, 100, u));
    assert.deepEqual(b.out, [100, 101]);
    b.reorder.fecAware = true;
    b.reorder.push(unit(1, 107, 0));
    assert.equal(b.out.length, 7);
    b.reorder.fecAware = false;
    for (const u of [1, 3, 4, 5, 6]) b.reorder.push(unit(1, 107, u));
    assert.equal(b.out.length, 8);
  });

  it('the packet numbers wrap from 65535 to 0 inside a gap', () => {
    const b = bench(true);
    // Units 0 to 6 are packets 65533, 65534, 65535, 0, 1, 2, 3. Packets 65535 and 0 are missing.
    for (const u of [0, 1, 4, 5]) b.reorder.push(unit(0xffff, 0xfffd, u));
    assert.deepEqual(b.out, [0xfffd, 0xfffe]);
    b.reorder.push(unit(0xffff, 0xfffd, 6));
    assert.deepEqual(b.out, [0xfffd, 0xfffe, 1, 2, 3]);
    // The next frame is frame 0; its first packet finds nothing missing.
    b.reorder.push(unit(0, 4, 0));
    assert.deepEqual(b.out.slice(5), [4]);
    assert.deepEqual([b.reorder.gapsSkippedEarly, b.reorder.gapsTimedOut, b.reorder.gapsOverrun], [1, 0, 0]);
  });

  it('a callback that says stop ends the flush', () => {
    const out: number[] = [];
    const reorder = new VideoReorder({ nowUs: () => T0_US, deliver: (p) => out.push(p.packetIndex) < 2 });
    reorder.push(unit(0, 100, 1));
    reorder.push(unit(0, 100, 2));
    reorder.push(unit(0, 100, 0));
    assert.deepEqual(out, [100, 101]);
  });
});
