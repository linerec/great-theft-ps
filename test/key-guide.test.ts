// SPDX-License-Identifier: AGPL-3.0-only
//
// The guide that is shown beside the picture is drawn as a pad: every button where it is on the controller, with its keys. This is
// what it is drawn from. A key that does two things at once (get into a car AND switch to the driving controls) used to be left out
// of it, and that is the key a player looks for first.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { defaultProfile, gta6Profile, gtaProfile } from '../src/engine/profile.ts';
import { litPads, padGuide, PadLights } from '../web/keymap.ts';
import { BUTTON, emptyPadState } from '../src/engine/types.ts';

afterEach(() => setLang('en'));

describe('the key guide', () => {
  it('lists a key that presses a button and also switches a layer under that button', () => {
    assert.equal(padGuide(gtaProfile()).buttons.pyramid, 'F');
  });

  it('lists a key under every button it presses, and says nothing of a layer it switches', () => {
    const profile = defaultProfile();
    profile.layers[0]!.bindings = { KeyG: 'btn:cross+btn:moon', KeyH: 'toggle:walk' };
    const guide = padGuide(profile);
    assert.equal(guide.buttons.cross, 'G');
    assert.equal(guide.buttons.moon, 'G');
    assert.ok(!Object.values(guide.buttons).some((keys) => /\bH\b/.test(keys)), 'a key that only switches a layer is not a button');
  });

  it('has every button of the pad, with or without a key, so that the picture of the pad is whole', () => {
    const profile = defaultProfile();
    profile.layers[0]!.bindings = { KeyG: 'btn:cross' };
    const guide = padGuide(profile);
    const pad = ['cross', 'moon', 'box', 'pyramid', 'l1', 'r1', 'l2', 'r2', 'l3', 'r3', 'dpad_up', 'dpad_right', 'dpad_down', 'dpad_left', 'touchpad', 'options', 'share', 'ps'];
    assert.deepEqual(Object.keys(guide.buttons).sort(), [...pad].sort());
    assert.equal(guide.buttons.moon, '');
    assert.deepEqual(guide.move, { up: '?', left: '?', down: '?', right: '?' });
  });

  it('says which key pushes the left stick each way, so that they can be drawn around it', () => {
    const profile = defaultProfile();
    Object.assign(profile.layers[0]!.bindings, { KeyW: 'none', KeyS: 'none', KeyA: 'none', KeyD: 'none', KeyE: 'stick:left:up', KeyD2: 'none', KeyF: 'stick:left:right' });
    assert.deepEqual(padGuide(profile).move, { up: 'E', left: '?', down: '?', right: 'F' });
    assert.deepEqual(padGuide(gtaProfile()).move, { up: 'W', left: 'A', down: 'S', right: 'D' });
  });

  it('shows the keys as they are now: W is the stick on foot and the accelerator once the driving keys are switched on', () => {
    const onFoot = padGuide(gta6Profile());
    assert.equal(onFoot.buttons.r2, 'Left click');
    assert.equal(onFoot.buttons.r1, 'Q, Mouse forward');
    assert.equal(onFoot.move.up, 'W');
    assert.equal(onFoot.buttons.l3, 'Left Shift, Z');
    assert.equal(onFoot.buttons.l2, 'Right click', 'a layer that is on while its key is held is always shown');
    assert.deepEqual(onFoot.notes.map((n) => n.label), ['Walk']);
    const driving = padGuide(gta6Profile(), ['vehicle']);
    assert.equal(driving.buttons.r2, 'W');
    assert.equal(driving.buttons.l2, 'S, Right click');
    assert.equal(driving.buttons.r1, 'Left click, Mouse forward');
    assert.equal(driving.buttons.l3, 'E, Left Shift, Z');
    assert.deepEqual(driving.move, { up: 'I', left: 'A', down: 'K', right: 'D' });
    assert.deepEqual(driving.notes.at(-1), { label: 'Keys now', keys: 'vehicle layer' });
    // A layer that is not switched on by a key (it has a hold key) is not something to switch on from outside.
    assert.deepEqual(padGuide(gta6Profile(), ['aim']).buttons, onFoot.buttons);
  });

  it('is the same pad in Korean, with the same keys', () => {
    const en = padGuide(gtaProfile());
    setLang('ko');
    const ko = padGuide(gtaProfile());
    assert.deepEqual(Object.keys(ko.buttons), Object.keys(en.buttons));
    assert.equal(ko.buttons.pyramid, 'F');
    assert.deepEqual(ko.move, en.move);
  });
});

describe('the key guide lights what is pressed', () => {
  it('names the pressed buttons, a pulled trigger and a pushed stick by the places they have in the drawing', () => {
    const s = emptyPadState();
    assert.deepEqual(litPads(s), []);
    s.buttons = BUTTON.cross | BUTTON.dpad_up | BUTTON.l3;
    s.r2 = 255;
    s.leftY = -1;
    assert.deepEqual(litPads(s), ['cross', 'dpad_up', 'l3', 'r2', 'left']);
  });

  it('leaves out a trigger that only rests a little above zero and a stick that is barely off centre', () => {
    const s = emptyPadState();
    s.l2 = 10;
    s.rightX = 0.1;
    assert.deepEqual(litPads(s), []);
    s.l2 = 200;
    s.rightX = 0.5;
    assert.deepEqual(litPads(s), ['l2', 'right']);
  });

  it('touches the page only when what is pressed changes, and again after the pads were drawn anew', () => {
    const toggles: Array<[string, boolean]> = [];
    const el = (pad: string) => ({ dataset: { pad }, classList: { toggle: (_c: string, on: boolean) => void toggles.push([pad, on]) } });
    const root = { querySelectorAll: () => [el('cross'), el('r2')] } as unknown as HTMLElement;
    const lights = new PadLights(() => [root]);
    const s = emptyPadState();
    s.buttons = BUTTON.cross;
    lights.update(s);
    assert.deepEqual(toggles, [['cross', true], ['r2', false]]);
    for (let i = 0; i < 10; i++) lights.update({ ...s });
    assert.equal(toggles.length, 2, 'the same buttons, frame after frame: nothing is touched');
    s.r2 = 255;
    lights.update(s);
    assert.deepEqual(toggles.slice(2), [['cross', true], ['r2', true]]);
    lights.redrawn();
    lights.update(s);
    assert.equal(toggles.length, 6, 'new elements are lit even though the state is the same');
  });
});
