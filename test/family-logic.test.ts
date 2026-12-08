// SPDX-License-Identifier: AGPL-3.0-only
//
// The owner's family controls that need no browser (web/family-logic.ts): the one-click schedules and how time is said.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { fillPreset, formatMinutes, presetLabel, SCHEDULE_PRESETS } from '../web/family-logic.ts';

afterEach(() => setLang('en'));

describe('a length of time', () => {
  it('is said in minutes, hours, or both, in the language in use', () => {
    assert.equal(formatMinutes(45), '45 min');
    assert.equal(formatMinutes(60), '1 h');
    assert.equal(formatMinutes(90), '1 h 30 min');
    assert.equal(formatMinutes(0), '0 min');
    setLang('ko');
    assert.equal(formatMinutes(180), '3시간');
    assert.equal(formatMinutes(90), '1시간 30분');
  });
});

describe('the one-click schedules', () => {
  it('include the two the owner asked for, and each is a limit the server takes, with more at the weekend', () => {
    const labels = SCHEDULE_PRESETS.map(presetLabel);
    assert.ok(labels.includes('Weekdays 1 h, weekend 3 h'), labels.join(' | '));
    assert.ok(labels.includes('Weekdays 2 h, weekend 4 h'), labels.join(' | '));
    for (const p of SCHEDULE_PRESETS) {
      for (const m of [p.weekday, p.weekend]) assert.ok(Number.isInteger(m) && m > 0 && m <= 1440, String(m));
      assert.ok(p.weekend > p.weekday);
    }
    setLang('ko');
    assert.ok(SCHEDULE_PRESETS.map(presetLabel).includes('평일 1시간, 주말 3시간'));
  });

  it('fill in the minutes per day and the weekend\'s, and save nothing by themselves', () => {
    const fields = { daily: { value: '90' }, weekend: { value: '' } };
    fillPreset({ weekday: 60, weekend: 180 }, fields);
    assert.deepEqual(fields, { daily: { value: '60' }, weekend: { value: '180' } });
  });
});
