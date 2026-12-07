// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MappingEngine } from '../src/engine/engine.ts';
import { consoleProfile, defaultProfile, gta5ConsoleProfile, parseProfileText, PRESETS, validateProfile, type Profile } from '../src/engine/profile.ts';

/** The largest right-stick deflection while the mouse turns at `degPerSecond` for half a second. */
function stickFor(profile: Profile, degPerSecond: number): number {
  const engine = new MappingEngine(profile);
  const counts = (degPerSecond * 0.004) / profile.mouse.degPerCount;
  let most = 0;
  for (let i = 0; i < 125; i++) {
    engine.mouseMove(counts, 0);
    most = Math.max(most, Math.abs(engine.tick(0.004).rightX));
  }
  return most;
}

describe('the profile the page starts with for a console', () => {
  it('is a valid profile that survives being saved and read back', () => {
    for (const p of [consoleProfile(), gta5ConsoleProfile()]) {
      const checked = validateProfile(p);
      assert.ok(checked.ok, checked.ok ? '' : checked.errors.join('; '));
      const back = parseProfileText(JSON.stringify(p));
      assert.ok(back.ok, back.ok ? '' : back.errors.join('; '));
      assert.deepEqual(back.profile, p);
    }
  });

  it('is a generic game, not GTA V\'s measurement for every game, and has no table so that measuring is offered', () => {
    const p = consoleProfile();
    assert.equal(p.calibration.horizontal, null);
    assert.equal(p.inGame.innerDeadzone, 0.1);
    assert.ok(p.inGame.responseCurve > 1, 'slower near the centre, as most games are');
    assert.ok(p.inGame.maxTurnRateAtFullStick >= 120 && p.inGame.maxTurnRateAtFullStick <= 360);
    assert.equal(p.game.id, null);
  });

  it('has the feel the owner chose: no smoothing, a short carry-over, no ramp on keys', () => {
    for (const p of [consoleProfile(), gta5ConsoleProfile()]) {
      assert.equal(p.mouse.smoothingMs, 0);
      assert.equal(p.mouse.carryMs, 100);
      assert.equal(p.keys.rampUpMs, 0);
      assert.equal(p.mouse.degPerCount, 0.053);
    }
  });

  it('leaves the generic profile as it was (the tests and the practice range build on it)', () => {
    assert.equal(defaultProfile().inGame.innerDeadzone, 0.1);
    assert.equal(defaultProfile().calibration.horizontal, null);
  });
});

describe('GTA V as measured on a PS5', () => {
  it('keeps the measurement, under its own name, and can be chosen as a preset', () => {
    const p = gta5ConsoleProfile();
    assert.equal(p.inGame.innerDeadzone, 0.37);
    assert.equal(p.calibration.horizontal!.at(-1)![1], 68.4);
    assert.match(p.game.name, /GTA V/);
    assert.ok(PRESETS.some((x) => x.make().calibration.horizontal?.at(-1)?.[1] === 68.4), 'offered with the presets');
  });

  it("gets an ordinary turn past GTA V's measured dead zone, where the generic profile stays inside it", () => {
    // 45 deg/s is an ordinary turn of the hand. GTA V does not move the camera below 0.37 of the stick (measured).
    assert.ok(stickFor(defaultProfile(), 45) < 0.37, 'the generic profile: the view did not move (the reported fault)');
    assert.ok(stickFor(gta5ConsoleProfile(), 45) > 0.37);
  });
});
