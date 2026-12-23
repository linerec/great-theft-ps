// SPDX-License-Identifier: AGPL-3.0-only
//
// What the cover says the game will start with (web/home-facts.ts): the picture of a preset, and what it is played with.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { QUALITY_PRESETS } from '../src/bridge/quality.ts';
import { pictureText, playedWith } from '../web/home-facts.ts';

afterEach(() => setLang('en'));

describe('the facts on the cover', () => {
  it('say the height and the frame rate a preset really asks for, and nothing for a preset that is not there', () => {
    assert.equal(pictureText('quality'), '1080p · 60 fps');
    assert.equal(pictureText('balanced'), '540p · 30 fps');
    assert.equal(pictureText('toString'), '');
    assert.equal(pictureText(''), '');
  });

  it('have words for every preset that can be chosen in the options', () => {
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    const list = /<select id="qualityPreset"[\s\S]*?<\/select>/.exec(html)![0];
    const values = [...list.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]!);
    assert.deepEqual([...values].sort(), Object.keys(QUALITY_PRESETS).sort());
    for (const v of values) assert.match(pictureText(v), /^\d+p · \d+ fps$/);
  });

  it('name what the game is played with: a connected controller first, since the drawn buttons go while it is there', () => {
    assert.equal(playedWith({ pad: null, touch: true, finger: true }), 'Touch pad');
    assert.equal(playedWith({ pad: 'DualSense', touch: true, finger: true }), 'DualSense');
    assert.equal(playedWith({ pad: null, touch: false, finger: true }), 'Controller');
    assert.equal(playedWith({ pad: null, touch: false, finger: false }), 'Keyboard and mouse');
    setLang('ko');
    assert.notEqual(playedWith({ pad: null, touch: true, finger: true }), 'Touch pad', 'in the language of the page');
  });
});
