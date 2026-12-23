// SPDX-License-Identifier: AGPL-3.0-only
//
// How much is seen of the touch pad and how large it is (web/touch-look.ts): whatever a browser kept, the result can be used.

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { DEFAULT_TOUCH_LOOK, readTouchLook, SEE_MIN, SIZE_FACTOR } from '../web/touch-look.ts';

it('reads back what was chosen', () => {
  assert.deepEqual(readTouchLook(JSON.stringify({ see: 40, size: 'large' })), { see: 40, size: 'large' });
});

it('is the usual look when nothing, or nonsense, was kept', () => {
  for (const raw of [null, '', 'null', '7', '{', '[]', '{"see":"40","size":"toString"}', '{"see":null,"size":3}']) assert.deepEqual(readTouchLook(raw), DEFAULT_TOUCH_LOOK, String(raw));
});

it('never lets the buttons fade so far that they cannot be found again, nor past solid', () => {
  assert.equal(readTouchLook('{"see":0}').see, SEE_MIN);
  assert.equal(readTouchLook('{"see":900}').see, 100);
  assert.ok(SEE_MIN >= 20);
});

it('has a smaller and a larger size around the usual one', () => {
  assert.ok(SIZE_FACTOR.small < 1 && SIZE_FACTOR.medium === 1 && SIZE_FACTOR.large > 1);
});

it('hands out a look of its own each time: changing one does not change the usual one', () => {
  readTouchLook(null).see = 30;
  assert.equal(DEFAULT_TOUCH_LOOK.see, 75);
});
