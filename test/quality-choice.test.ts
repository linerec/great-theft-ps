// SPDX-License-Identifier: AGPL-3.0-only
//
// The quality the page starts with (web/quality-choice.ts): it used to be 540p on every visit.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { startingQuality } from '../web/quality-choice.ts';

const pc = { touch: false, saveData: false, cellular: false };

describe('the starting picture quality', () => {
  it('is 1080p60 on a computer and 720p60 on a phone, as chiaki-ng starts a PS5 at home and away', () => {
    assert.equal(startingQuality(null, '', pc), 'quality');
    assert.equal(startingQuality(null, '', { ...pc, touch: true }), 'low-latency');
  });
  it('is lighter on a device that saves data or is on mobile data', () => {
    assert.equal(startingQuality(null, '', { ...pc, saveData: true }), 'balanced');
    assert.equal(startingQuality(null, '', { ...pc, touch: true, cellular: true }), 'balanced');
  });
  it('keeps what was chosen before, and ?quality= comes first; nonsense is ignored', () => {
    assert.equal(startingQuality(null, 'saver', pc), 'saver');
    assert.equal(startingQuality('balanced', 'saver', pc), 'balanced');
    assert.equal(startingQuality('huge', 'toString', pc), 'quality');
  });
});
