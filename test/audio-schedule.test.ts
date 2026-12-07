// SPDX-License-Identifier: AGPL-3.0-only
//
// When each piece of decoded sound is started (web/audio-schedule.ts).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { audioTargetMs, AudioScheduler, TypicalDecode } from '../web/audio-schedule.ts';

const FRAME = 0.01; // a 10 ms Opus frame

describe('placing pieces of sound on the sound card clock', () => {
  it('puts the first piece the target delay ahead of now and the next ones right behind it, seamlessly', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    assert.equal(s.place(1.0, FRAME, 0), 1.08);
    assert.ok(Math.abs(s.place(1.01, FRAME, 10000)! - 1.09) < 1e-9);
    assert.ok(Math.abs(s.place(1.02, FRAME, 20000)! - 1.1) < 1e-9);
    assert.equal(s.underruns, 0);
    assert.ok(Math.abs(s.bufferedSec(1.02) - 0.09) < 1e-9);
  });

  it('starts again with the cushion when a piece comes after the schedule ran dry, and counts the gap', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    s.place(1.0, FRAME, 0); // runs until 1.09
    const start = s.place(1.5, FRAME, 10000)!; // 400 ms of nothing
    assert.equal(start, 1.58);
    assert.equal(s.underruns, 1);
    assert.ok(Math.abs(s.place(1.51, FRAME, 20000)! - 1.59) < 1e-9, 'and the next piece follows it');
  });

  it('counts a piece that comes just too late for the card as a gap too', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08, minLeadSec: 0.005 });
    s.place(1.0, FRAME, 0); // next start is 1.09
    s.place(1.086, FRAME, 10000); // 4 ms before the next start: closer than the card needs
    assert.equal(s.underruns, 1);
  });

  it('drops pieces that come too far ahead of the clock, so the sound does not run behind the picture', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08, maxAheadSec: 0.06 });
    // A burst of 25 frames within one instant: they pile up.
    const starts = Array.from({ length: 25 }, (_, i) => s.place(1.0, FRAME, i * 10000));
    const placed = starts.filter((x) => x !== null).length;
    // The first 80 ms is the cushion (silence before the first piece). A piece may start at most target + maxAhead =
    // 140 ms from now, so pieces starting at 80, 90, ... 140 ms fit: seven of them, ending 150 ms ahead.
    assert.equal(placed, 7);
    assert.equal(s.dropped, 25 - placed);
    assert.ok(Math.abs(s.bufferedSec(1.0) - 0.15) < 1e-9);
    // Later, when the clock has caught up, pieces are accepted again.
    assert.notEqual(s.place(1.1, FRAME, 250000), null);
  });

  it('lets a lost frame pass in silence', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    s.place(1.0, FRAME, 0);
    assert.ok(Math.abs(s.place(1.02, FRAME, 20000)! - 1.1) < 1e-9, 'the piece after the gap keeps its place in time');
    assert.ok(Math.abs(s.place(1.02, FRAME, 30000)! - 1.11) < 1e-9, 'the next piece follows without another gap');
    assert.equal(s.underruns, 0);
  });

  it('uses the silence in the timestamp before checking whether the next piece is late', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    s.place(1.0, FRAME, 0);
    assert.ok(Math.abs(s.place(1.086, FRAME, 20000)! - 1.1) < 1e-9);
    assert.equal(s.underruns, 0, 'the missing 10 ms leaves enough lead for the card');
  });

  it('starts with the cushion even when the first decoded timestamp is not zero', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    assert.equal(s.place(2.0, FRAME, 10000), 2.08);
  });

  it('drops at once what is far beyond a new lower target, and restarts a gap at the higher one', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.2, maxAheadSec: 0.03 });
    s.place(1.0, FRAME, 0);
    s.setTarget(0.05);
    // Next start is 1.21; 0.05 + 0.03 = 0.08 ahead is the most now: this one is dropped.
    assert.equal(s.place(1.0, FRAME, 10000), null);
    s.setTarget(0.3);
    assert.equal(s.place(5.0, FRAME, 20000), 5.3, 'a gap restarts at the higher target');
  });

  it('forgets everything on reset (a pause, a hidden tab, a new connection)', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    s.place(1.0, FRAME, 0);
    s.reset();
    assert.equal(s.bufferedSec(1.0), 0);
    assert.equal(s.place(3.0, FRAME, 90000), 3.08);
    assert.ok(Math.abs(s.place(3.01, FRAME, 100000)! - 3.09) < 1e-9);
    assert.equal(s.underruns, 0, 'a reset is not a gap');
  });

  /** Pieces arriving every 10 ms (each `late` seconds after its time), placed; what each call said is kept. */
  const play = (s: AudioScheduler, from: number, count: number, startAt: number, late: (i: number) => number = () => 0) => {
    const out: Array<{ i: number; now: number; start: number | null; fadeIn: boolean; fadeOut: boolean }> = [];
    for (let i = from; i < from + count; i++) {
      const now = startAt + (i - from) * FRAME + late(i);
      const start = s.place(now, FRAME, i * 10000);
      out.push({ i, now, start, fadeIn: s.fadeIn, fadeOut: s.fadeOut });
    }
    return out;
  };
  /** Where the sound is played from the clock, for an on-time piece: its start minus its arrival. */
  const leadOf = (p: { now: number; start: number | null }): number => p.start! - p.now;

  it('follows a higher target while it plays, by short silences that fade out and in, and never waits for a gap', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.04 });
    play(s, 0, 30, 1.0);
    s.setTarget(0.1);
    const after = play(s, 30, 150, 1.3);
    assert.equal(s.underruns, 0);
    assert.equal(s.dropped, 0);
    assert.ok(s.stretched >= 6, `${s.stretched} silences for 60 ms`);
    // Each seam: the piece before fades out, the one after starts at most 10 ms later and fades in.
    for (let k = 1; k < after.length; k++) {
      const gap = after[k]!.start! - (after[k - 1]!.start! + FRAME);
      assert.ok(gap > -1e-9 && gap <= 0.01 + 1e-9, `a silence of ${gap}`);
      if (gap > 1e-9) assert.ok(after[k - 1]!.fadeOut && after[k]!.fadeIn, 'faded on both sides');
    }
    const settled = after.findIndex((p) => Math.abs(leadOf(p) - 0.1) < 0.006);
    assert.ok(settled > 0 && settled < 100, `at the new delay after ${settled} pieces (under a second)`);
    assert.ok(Math.abs(leadOf(after.at(-1)!) - 0.1) < 0.006);
  });

  it('follows a lower target while it plays by leaving out whole frames, faded, never a burst', () => {
    const s = new AudioScheduler({ targetDelaySec: 0.12 });
    play(s, 0, 30, 1.0);
    s.setTarget(0.07);
    const after = play(s, 30, 150, 1.3);
    assert.equal(s.underruns, 0);
    assert.ok(s.trimmed >= 4, `${s.trimmed} frames left out for 50 ms`);
    assert.equal(s.dropped, s.trimmed, 'none dropped all at once');
    const left = after.filter((p) => p.start === null).map((p) => p.i);
    for (const i of left) {
      const before = after.find((p) => p.i === i - 1)!;
      const next = after.find((p) => p.i === i + 1)!;
      assert.ok(before.fadeOut && next.fadeIn, 'the frame before fades out, the one after fades in');
      assert.ok(Math.abs(next.start! - (before.start! + FRAME)) < 1e-9, 'and takes its place without a gap');
    }
    const end = leadOf(after.at(-1)!);
    assert.ok(end >= 0.07 - 0.006 && end <= 0.07 + FRAME + 0.006, `ends ${end * 1000} ms ahead`);
  });

  it('does not chase the network\'s jitter: pieces that come late are not a delay to correct', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const s = new AudioScheduler({ targetDelaySec: 0.08 });
    const out = play(s, 0, 500, 1.0, () => random() * 0.015);
    assert.equal(s.underruns, 0);
    assert.equal(s.trimmed, 0);
    assert.ok(s.stretched <= 2, `${s.stretched} silences put in`);
    const leads = out.slice(-50).map((p, k) => p.start! - (1.0 + (450 + k) * FRAME));
    assert.ok(Math.max(...leads) < 0.08 + 0.012, 'the delay stays near the target');
  });
});

describe('the target delay of the sound', () => {
  it('is the pacing delay plus the decoder\'s typical time plus a refresh, less the sound card\'s own latency, plus a margin', () => {
    assert.equal(audioTargetMs({ pacingMs: 40, decodeMs: 6, refreshMs: 16, outputLatencySec: 0.02, marginMs: 10 }), 52);
    assert.equal(audioTargetMs({ pacingMs: 40, decodeMs: 6, refreshMs: 16, baseLatencySec: 0.01, marginMs: 10 }), 62, 'the base latency when the output latency is not known');
    assert.equal(audioTargetMs({ pacingMs: 40, decodeMs: 6, refreshMs: 16, outputLatencySec: 0, baseLatencySec: 0.005, marginMs: 10 }), 67, 'a latency of 0 is "not known"');
    assert.equal(audioTargetMs({ pacingMs: 0, decodeMs: 2, refreshMs: 8, outputLatencySec: 0.2 }), 0, 'never below 0');
    assert.equal(audioTargetMs({ pacingMs: Number.NaN, decodeMs: -3, refreshMs: 16 }), 26, 'nonsense counts as 0; the margin is 10 ms by default');
  });

  it('takes the decoder\'s typical time from the last ten seconds, so one slow frame does not move it', () => {
    const d = new TypicalDecode();
    assert.equal(d.ms, 0);
    for (const ms of [5, 6, 5, 80, 6, 0, 5]) d.push(ms);
    assert.equal(d.ms, 6);
    for (let i = 0; i < 10; i++) d.push(12);
    assert.equal(d.ms, 12, 'older seconds are forgotten');
    d.clear();
    assert.equal(d.ms, 0);
  });
});
