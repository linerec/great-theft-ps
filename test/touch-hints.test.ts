// SPDX-License-Identifier: AGPL-3.0-only
//
// The hints for someone who plays by touch (web/touch-hints.ts): when the home screen hint is said, and that the marks on
// the touch pad come once per browser.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { coachDue, COACH_KEY, homeScreenHintWanted } from '../web/touch-hints.ts';

describe('the home screen hint', () => {
  it('is said in a browser tab', () => {
    assert.equal(homeScreenHintWanted({ standalone: false }), true);
    assert.equal(homeScreenHintWanted({ standalone: false, iosStandalone: false }), true);
  });
  it('is not said once the page runs from the home screen: by display-mode, or by the flag of an iPhone', () => {
    assert.equal(homeScreenHintWanted({ standalone: true }), false);
    assert.equal(homeScreenHintWanted({ standalone: false, iosStandalone: true }), false);
  });
});

describe('the marks on the touch pad', () => {
  it('come in a browser that has not seen them, and not again', () => {
    assert.equal(COACH_KEY, 'gtp.touch.coached');
    assert.equal(coachDue(null), true);
    assert.equal(coachDue(''), true);
    assert.equal(coachDue('1'), false);
  });
});
