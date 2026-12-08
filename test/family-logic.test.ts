// SPDX-License-Identifier: AGPL-3.0-only
//
// The owner's family controls that need no browser (web/family-logic.ts): the one-click schedules, how time is said, the week view.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { dayLabel, fillPreset, formatMinutes, presetLabel, SCHEDULE_PRESETS, weekRows } from '../web/family-logic.ts';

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

describe('the owner\'s week view', () => {
  it('names each day by its weekday in the language in use, and the last one "Today"', () => {
    assert.equal(dayLabel('2026-11-23', false), 'Mon');
    assert.equal(dayLabel('2026-11-24', true), 'Today');
    setLang('ko');
    assert.equal(dayLabel('2026-11-23', false), '월');
    assert.equal(dayLabel('2026-11-24', true), '오늘');
  });

  it('gives minutes per day, the week\'s total, and bars measured against the longest day of the whole table', () => {
    const rows = weekRows([{ name: 'Mia', seconds: [0, 3600, 1800] }, { name: 'Jiho', seconds: [7200, 0, 90] }]);
    assert.deepEqual(rows[0], { name: 'Mia', minutes: [0, 60, 30], total: 90, fill: [0, 50, 25] });
    assert.deepEqual(rows[1], { name: 'Jiho', minutes: [120, 0, 2], total: 122, fill: [100, 0, 1] });
    assert.deepEqual(weekRows([{ name: 'Bo', seconds: [0, 0] }])[0]!.fill, [0, 0], 'a week with no play has empty bars');
  });
});
