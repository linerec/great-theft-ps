// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { consoleProfile } from '../src/engine/profile.ts';
import { ceilingHandSpeed, cm360Of, convertSensitivity, degPerCountFromCm360, degPerCountFromGame, dismissMeasuring, FEEL_PRESETS, offerMeasuring, presetOf, RawMouseGate, SENS_GAMES, SENSITIVITY_MAX, SENSITIVITY_MIN, stepSensitivity } from '../web/mouse-feel.ts';

describe('the starting points for the mouse feel', () => {
  it('include what the page starts with for a console, so that it can be gone back to', () => {
    assert.equal(presetOf(consoleProfile().mouse), 'sharp');
  });

  it('are different from each other, and each is recognised by its own values', () => {
    assert.equal(new Set(FEEL_PRESETS.map((p) => `${p.set.smoothingMs}/${p.set.smoothingFadeRate}/${p.set.carryMs}/${p.set.curve}`)).size, FEEL_PRESETS.length);
    for (const p of FEEL_PRESETS) assert.equal(presetOf(p.set), p.id);
  });

  it('say "changed by hand" for anything else', () => {
    assert.equal(presetOf({ smoothingMs: 7, smoothingFadeRate: 0, carryMs: 0, curve: 1 }), null);
    assert.equal(presetOf({ ...FEEL_PRESETS[1]!.set, smoothingFadeRate: 41 }), null, 'the fade counts too');
  });

  it('only ever set values the profile accepts', () => {
    for (const p of FEEL_PRESETS) {
      assert.ok(p.set.smoothingMs >= 0 && p.set.smoothingMs <= 200);
      assert.ok(p.set.smoothingFadeRate >= 0 && p.set.smoothingFadeRate <= 2000);
      assert.ok(p.set.carryMs >= 0 && p.set.carryMs <= 2000);
      assert.ok(p.set.curve >= 0.5 && p.set.curve <= 3);
    }
  });
});

describe('stepSensitivity', () => {
  it('goes up and down by the same ratio, and a step back lands where it began', () => {
    const up = stepSensitivity(0.05, 1);
    assert.equal(up, 0.053);
    assert.equal(stepSensitivity(up, -1), 0.05);
  });

  it('is as large, in proportion, for a small value as for a large one', () => {
    assert.ok(Math.abs(stepSensitivity(0.02, 1) / 0.02 - 1.06) < 0.03);
    assert.ok(Math.abs(stepSensitivity(0.2, 1) / 0.2 - 1.06) < 0.01);
  });

  it('stops at the ends of the slider', () => {
    assert.equal(stepSensitivity(SENSITIVITY_MAX, 1), SENSITIVITY_MAX);
    assert.equal(stepSensitivity(SENSITIVITY_MIN, -1), SENSITIVITY_MIN);
  });

  it('is never stuck: even at the smallest values a press changes the number', () => {
    assert.ok(stepSensitivity(0.01, 1) > 0.01);
    assert.ok(stepSensitivity(0.011, -1) < 0.011);
  });
});

describe('RawMouseGate: a movement is counted once', () => {
  it('counts ordinary moves while no raw updates come', () => {
    const g = new RawMouseGate(100);
    assert.equal(g.ordinary(0), true);
    assert.equal(g.ordinary(5000), true);
  });

  it('leaves the ordinary move out while raw updates are arriving, and takes it up again when they stop', () => {
    const g = new RawMouseGate(100);
    g.raw(1000);
    assert.equal(g.ordinary(1016), false, 'the same movement, a frame later');
    g.raw(1030);
    assert.equal(g.ordinary(1040), false);
    assert.equal(g.ordinary(1129), false);
    assert.equal(g.ordinary(1130), true, 'no raw update for the quiet time');
  });

  it('forgets when reset', () => {
    const g = new RawMouseGate(100);
    g.raw(10);
    g.reset();
    assert.equal(g.ordinary(11), true);
  });
});

describe('the sensitivity from another game', () => {
  const yaw = (id: string): number => SENS_GAMES.find((g) => g.id === id)!.yaw;
  const near = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) < eps, `${a} against ${b}`);

  it('uses each game\'s own degrees per count', () => {
    near(degPerCountFromGame(yaw('source'), 2), 0.044);
    near(degPerCountFromGame(yaw('valorant'), 0.4), 0.028);
    near(degPerCountFromGame(yaw('overwatch'), 5), 0.033);
  });

  it('turns cm/360 and DPI into degrees per count and back', () => {
    // 800 DPI, 34.6 cm per turn is the well-known CS sensitivity 1.5 (0.033 degrees per count).
    near(degPerCountFromCm360(34.636, 800), 0.033, 1e-5);
    near(cm360Of(0.033, 800), 34.636, 1e-3);
    for (const [cm, dpi] of [[25, 1600], [60, 400]] as const) near(cm360Of(degPerCountFromCm360(cm, dpi), dpi), cm);
  });

  it('says how fast the hand can go before the game\'s top turn speed is reached', () => {
    // 0.044 deg/count at 800 DPI is 35.2 degrees per inch; a game that turns 180 deg/s at most is reached at 5.11 in/s.
    near(ceilingHandSpeed(0.044, 800, 180), (180 / 35.2) * 2.54);
  });

  it('warns when an ordinary quick movement of the hand would ask for more than the game turns, and not otherwise', () => {
    const slow = convertSensitivity({ kind: 'game', yaw: yaw('source'), sens: 2 }, 800, 180)!;
    assert.equal(slow.degPerCount, 0.044);
    assert.equal(slow.tooFast, true, `${slow.ceilingCmPerSec} cm/s`);
    const fastGame = convertSensitivity({ kind: 'game', yaw: yaw('source'), sens: 2 }, 800, 1000)!;
    assert.equal(fastGame.tooFast, false, `${fastGame.ceilingCmPerSec} cm/s`);
    assert.equal(slow.clamped, false);
  });

  it('keeps the result within the slider and says so', () => {
    const huge = convertSensitivity({ kind: 'game', yaw: yaw('valorant'), sens: 10 }, 800, 360)!;
    assert.equal(huge.degPerCount, SENSITIVITY_MAX);
    assert.equal(huge.clamped, true);
    const tiny = convertSensitivity({ kind: 'cm360', cm: 500 }, 3200, 360)!;
    assert.equal(tiny.degPerCount, SENSITIVITY_MIN);
    assert.equal(tiny.clamped, true);
  });

  it('refuses what is not a number above zero', () => {
    assert.equal(convertSensitivity({ kind: 'game', yaw: 0.022, sens: 0 }, 800, 180), null);
    assert.equal(convertSensitivity({ kind: 'cm360', cm: NaN }, 800, 180), null);
    assert.equal(convertSensitivity({ kind: 'cm360', cm: 30 }, 0, 180), null);
    assert.equal(convertSensitivity({ kind: 'cm360', cm: -3 }, 800, 180), null);
  });
});

describe('the offer to measure the game', () => {
  it('is shown while the profile has no measured table, and not once it has one', () => {
    assert.equal(offerMeasuring(false, 'Default', []), true);
    assert.equal(offerMeasuring(true, 'Default', []), false);
  });

  it('stays away for a profile whose offer was put away, and only for that one', () => {
    const away = dismissMeasuring([], 'Default');
    assert.equal(offerMeasuring(false, 'Default', away), false);
    assert.equal(offerMeasuring(false, 'Elden Ring', away), true);
  });

  it('keeps the list short and without repeats', () => {
    let list: string[] = [];
    for (let i = 0; i < 80; i++) list = dismissMeasuring(list, `game ${i}`);
    list = dismissMeasuring(list, 'game 79');
    assert.equal(list.length, 50);
    assert.equal(new Set(list).size, 50);
    assert.equal(list.at(-1), 'game 79');
  });
});
