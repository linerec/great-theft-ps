// SPDX-License-Identifier: AGPL-3.0-only
//
// The key layout for GTA VI, and the choice of three in the "Keyboard" tab: the layout for GTA VI, the general one, a person's
// own. The layout is checked for what it sends to the pad, not against the game (nobody has tried it there yet).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MappingEngine } from '../src/engine/engine.ts';
import { defaultProfile, gta6Profile, PRESETS, validateProfile } from '../src/engine/profile.ts';
import { BUTTON } from '../src/engine/types.ts';
import { chooseStyle, KEY_STYLES, styleOf } from '../web/key-style.ts';

const DT = 1 / 250;
const has = (buttons: number, name: keyof typeof BUTTON): boolean => (buttons & BUTTON[name]) !== 0;

describe('the key layout for GTA VI', () => {
  it('is a valid profile and one of the presets', () => {
    const checked = validateProfile(JSON.parse(JSON.stringify(gta6Profile())));
    assert.ok(checked.ok, checked.ok ? '' : checked.errors.join('; '));
    assert.ok(PRESETS.some((p) => p.id === 'gta6'));
  });

  it('on foot: Shift is the run button (L3), Q cover, Tab the weapons, E interacts, the mouse shoots and aims', () => {
    const e = new MappingEngine(gta6Profile());
    for (const [key, button] of [['ShiftLeft', 'l3'], ['KeyQ', 'r1'], ['Tab', 'l1'], ['KeyE', 'pyramid'], ['Space', 'cross'], ['KeyC', 'moon'], ['KeyR', 'box'], ['KeyP', 'options'], ['KeyM', 'touchpad']] as const) {
      e.keyDown(key);
      assert.ok(has(e.tick(DT).buttons, button), `${key} presses ${button}`);
      e.keyUp(key);
      for (let i = 0; i < 40; i++) e.tick(DT);
    }
    e.mouseButton(0, true);
    assert.equal(e.tick(DT).r2, 255);
    e.mouseButton(0, false);
    e.mouseButton(2, true);
    assert.equal(e.tick(DT).l2, 255);
    assert.deepEqual(e.activeLayers.includes('vehicle'), false, 'E and the rest leave the driving keys alone');
  });

  it('focus is one key for both sticks pressed at once', () => {
    const e = new MappingEngine(gta6Profile());
    e.keyDown('KeyZ');
    const s = e.tick(DT);
    assert.ok(has(s.buttons, 'l3') && has(s.buttons, 'r3'));
  });

  it('F gets in and switches to the driving keys: W is the accelerator, S the brake, the left button shoots with R1', () => {
    const e = new MappingEngine(gta6Profile());
    e.keyDown('KeyW');
    let s = e.tick(DT);
    assert.equal(s.r2, 0, 'on foot W is the stick');
    for (let i = 0; i < 40; i++) s = e.tick(DT);
    assert.ok(s.leftY < -0.9, String(s.leftY));
    e.keyUp('KeyW');
    e.keyDown('KeyF');
    assert.ok(has(e.tick(DT).buttons, 'pyramid'));
    e.keyUp('KeyF');
    for (let i = 0; i < 40; i++) e.tick(DT);
    assert.ok(e.activeLayers.includes('vehicle'));
    e.keyDown('KeyW');
    s = e.tick(DT);
    assert.equal(s.r2, 255);
    assert.equal(Math.abs(s.leftY) < 0.01, true, 'the stick is not pushed by W while driving');
    e.keyUp('KeyW');
    e.keyDown('KeyS');
    assert.equal(e.tick(DT).l2, 255);
    e.keyUp('KeyS');
    e.mouseButton(0, true);
    s = e.tick(DT);
    assert.ok(has(s.buttons, 'r1') && s.r2 === 0, 'shooting from a vehicle is R1, and the accelerator is left alone');
    e.mouseButton(0, false);
    for (let i = 0; i < 40; i++) e.tick(DT);
    e.keyDown('KeyE');
    assert.ok(has(e.tick(DT).buttons, 'l3'), 'E is the horn while driving');
    e.keyUp('KeyE');
    e.keyDown('Space');
    assert.ok(has(e.tick(DT).buttons, 'cross'), 'Space is the handbrake');
    e.keyUp('Space');
    // Caps Lock puts the keys back by hand, for when the game and the keys have drifted apart.
    e.keyDown('CapsLock');
    e.tick(DT);
    e.keyUp('CapsLock');
    assert.equal(e.activeLayers.includes('vehicle'), false);
  });
});

describe('the choice of key layout', () => {
  it('knows which of the three a profile has', () => {
    assert.equal(styleOf(gta6Profile()), 'gta6');
    assert.equal(styleOf(defaultProfile()), 'default');
    const own = defaultProfile();
    own.layers[0]!.bindings.KeyJ = 'btn:cross';
    assert.equal(styleOf(own), 'custom');
    // The same keys written in another order are the same layout (a profile that went through a file or a server).
    const shuffled = gta6Profile();
    shuffled.layers[0]!.bindings = Object.fromEntries(Object.entries(shuffled.layers[0]!.bindings).reverse());
    assert.equal(styleOf(shuffled), 'gta6');
    assert.deepEqual(KEY_STYLES.map((s) => s.id), ['gta6', 'default']);
  });

  it('changes the keys and leaves the mouse and the name alone', () => {
    const mine = defaultProfile();
    mine.game.name = 'My game';
    mine.mouse.degPerCount = 0.123;
    mine.mouse.smoothingMs = 3;
    const { profile } = chooseStyle(mine, 'gta6', null);
    assert.equal(styleOf(profile), 'gta6');
    assert.equal(profile.mouse.degPerCount, 0.123);
    assert.equal(profile.mouse.smoothingMs, 3);
    assert.equal(profile.game.name, 'My game');
    assert.equal(styleOf(mine), 'default', 'the profile given is not changed');
    assert.ok(validateProfile(profile).ok);
  });

  it('remembers a layout made by hand while a ready-made one is in use, and brings it back', () => {
    const own = defaultProfile();
    own.layers[0]!.bindings.KeyJ = 'btn:cross';
    const toGta = chooseStyle(own, 'gta6', null);
    assert.equal(toGta.custom?.[0]?.bindings.KeyJ, 'btn:cross');
    const toDefault = chooseStyle(toGta.profile, 'default', toGta.custom);
    assert.equal(toDefault.custom?.[0]?.bindings.KeyJ, 'btn:cross', 'going from one ready-made layout to the other keeps it');
    const back = chooseStyle(toDefault.profile, 'custom', toDefault.custom);
    assert.equal(back.profile.layers[0]!.bindings.KeyJ, 'btn:cross');
    assert.equal(styleOf(back.profile), 'custom');
  });

  it('with no layout made by hand yet, "own" keeps the keys as they are, to be changed', () => {
    const { profile, custom } = chooseStyle(gta6Profile(), 'custom', null);
    assert.equal(styleOf(profile), 'gta6');
    assert.equal(custom, null);
  });
});
