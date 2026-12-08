// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FRAMES_PER_RUMBLE, HAPTICS_SILENCE_MS, HapticsRumble, hapticsStrength } from '../src/console/haptics-rumble.ts';

/** A haptics frame of 30 stereo samples, every left sample `left` and every right sample `right` (signs alternating). */
const frame = (left: number, right: number): Uint8Array => {
  const b = new Uint8Array(120);
  const v = new DataView(b.buffer);
  for (let i = 0; i < 30; i++) {
    v.setInt16(i * 4, i % 2 ? -left : left, true);
    v.setInt16(i * 4 + 2, i % 2 ? -right : right, true);
  }
  return b;
};

describe('a frame of haptics as a strength (chiaki-ng PushHapticsFrame)', () => {
  it('is the stronger channel\'s mean |sample| times 2, nothing at or below 100, capped at 65535', () => {
    assert.equal(hapticsStrength(frame(1000, 3000)), 6000);
    assert.equal(hapticsStrength(frame(50, 0)), 0, 'mean 100: not over the floor');
    assert.equal(hapticsStrength(frame(51, 0)), 512, 'faint but not silent: raised to 1 << 9, as chiaki-ng does');
    assert.equal(hapticsStrength(frame(300, 0)), 600);
    assert.equal(hapticsStrength(frame(32767, 0)), 65534);
    assert.equal(hapticsStrength(new Uint8Array(6)), 0, 'not whole stereo samples');
    assert.equal(hapticsStrength(new Uint8Array(0)), 0);
  });
});

describe('haptics as rumble', () => {
  const rig = () => {
    const got: Array<[number, number]> = [];
    let timer: (() => void) | null = null;
    const h = new HapticsRumble({
      onRumble: (s, w) => got.push([s, w]),
      setTimer: (fn, ms) => {
        assert.equal(ms, HAPTICS_SILENCE_MS);
        timer = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {
        timer = null;
      },
    });
    return { h, got, fireSilence: () => timer?.() };
  };

  it('averages every 3 frames into both motors (top 8 bits), says only changes, and stops after a silence', () => {
    const r = rig();
    r.h.push(frame(8000, 0));
    r.h.push(frame(8000, 0));
    assert.deepEqual(r.got, [], `nothing before ${FRAMES_PER_RUMBLE} frames`);
    r.h.push(frame(2000, 0)); // (16000 + 16000 + 4000) / 3 = 12000 -> 46
    assert.deepEqual(r.got, [[46, 46]]);
    for (let i = 0; i < 3; i++) r.h.push(frame(6000, 0)); // 12000 again: no message
    assert.deepEqual(r.got, [[46, 46]]);
    r.fireSilence();
    assert.deepEqual(r.got, [[46, 46], [0, 0]]);
  });

  it('a quiet game sends nothing, and stop() after a rumble sends 0 0 once', () => {
    const r = rig();
    for (let i = 0; i < 6; i++) r.h.push(frame(10, 10));
    assert.deepEqual(r.got, []);
    for (let i = 0; i < 3; i++) r.h.push(frame(30000, 0));
    r.h.stop();
    r.h.stop();
    assert.deepEqual(r.got, [[234, 234], [0, 0]]);
  });
});
