// SPDX-License-Identifier: AGPL-3.0-only
//
// The guide that is shown beside the picture is drawn as a pad: every button where it is on the controller, with its keys. This is
// what it is drawn from. A key that does two things at once (get into a car AND switch to the driving controls) used to be left out
// of it, and that is the key a player looks for first.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { defaultProfile, gtaProfile } from '../src/engine/profile.ts';
import { padGuide } from '../web/keymap.ts';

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

  it('is the same pad in Korean, with the same keys', () => {
    const en = padGuide(gtaProfile());
    setLang('ko');
    const ko = padGuide(gtaProfile());
    assert.deepEqual(Object.keys(ko.buttons), Object.keys(en.buttons));
    assert.equal(ko.buttons.pyramid, 'F');
    assert.deepEqual(ko.move, en.move);
  });
});
