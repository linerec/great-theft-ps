// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MappingEngine } from '../src/engine/engine.ts';
import { defaultProfile, gta6Profile, gtaProfile, validateProfile } from '../src/engine/profile.ts';
import { BUTTON } from '../src/engine/types.ts';
import { pressModeOf, setPressMode } from '../web/press-mode.ts';

describe('hold or toggle, for aiming and sprinting', () => {
  it('reads the general layout as holding both', () => {
    assert.equal(pressModeOf(defaultProfile(), 'aim'), 'hold');
    assert.equal(pressModeOf(defaultProfile(), 'sprint'), 'hold');
  });

  it('switches aiming to a toggle on the aim layer\'s own key, and back', () => {
    const toggled = setPressMode(defaultProfile(), 'aim', 'toggle');
    assert.equal(toggled.layers.find((l) => l.name === 'aim')!.bindings.Mouse2, 'latch:l2');
    assert.equal(pressModeOf(toggled, 'aim'), 'toggle');
    assert.ok(validateProfile(toggled).ok);
    const back = setPressMode(toggled, 'aim', 'hold');
    assert.deepEqual(back, defaultProfile(), 'back to exactly the general layout');
  });

  it('leaves the profile it was given alone', () => {
    const p = defaultProfile();
    setPressMode(p, 'sprint', 'toggle');
    assert.equal(p.layers[0]!.bindings.ShiftLeft, 'btn:l3');
  });

  it('makes sprint a toggle in the general layout only, not in the driving keys', () => {
    const p = setPressMode(gta6Profile(), 'sprint', 'toggle');
    assert.equal(p.layers[0]!.bindings.ShiftLeft, 'latch:l3');
    assert.equal(p.layers[0]!.bindings.KeyZ, 'btn:l3+btn:r3', 'a key doing more than sprint is left alone');
    assert.equal(p.layers.find((l) => l.name === 'vehicle')!.bindings.KeyE, 'btn:l3', 'nitrous stays a press');
  });

  it('has no switch where no key sprints with L3 (GTA V taps ✕ instead)', () => {
    assert.equal(pressModeOf(gtaProfile(), 'sprint'), null);
    assert.deepEqual(setPressMode(gtaProfile(), 'sprint', 'toggle'), gtaProfile());
  });

  it('does what it says in the engine: one press of Shift keeps L3 down until the next', () => {
    const e = new MappingEngine(setPressMode(defaultProfile(), 'sprint', 'toggle'));
    e.keyDown('ShiftLeft');
    e.tick(0.004);
    e.keyUp('ShiftLeft');
    for (let i = 0; i < 50; i++) e.tick(0.004);
    assert.ok(e.tick(0.004).buttons & BUTTON.l3);
    e.keyDown('ShiftLeft');
    e.tick(0.004);
    e.keyUp('ShiftLeft');
    assert.equal(e.tick(0.004).buttons & BUTTON.l3, 0);
  });
});
