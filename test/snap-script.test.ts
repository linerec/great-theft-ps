// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { latestThatFit, parseKeyScript } from '../web/snap-script.ts';

describe('the measuring run against a real console', () => {
  it('reads a ?keys= script', () => {
    assert.deepEqual(parseKeyScript('ArrowRight, wait:1500,hold:KeyW:2000,hold:KeyS,mouse0,mouse2,shot'), [
      { kind: 'tap', code: 'ArrowRight' },
      { kind: 'wait', ms: 1500 },
      { kind: 'hold', code: 'KeyW', ms: 2000 },
      { kind: 'hold', code: 'KeyS', ms: 500 },
      { kind: 'mouse', button: 0 },
      { kind: 'mouse', button: 2 },
      { kind: 'shot' },
    ]);
    assert.deepEqual(parseKeyScript(null), []);
  });

  it('keeps the latest pictures that fit, and at least the last one', () => {
    assert.deepEqual(latestThatFit(['aaaa', 'bb', 'cc'], 5), ['bb', 'cc']);
    assert.deepEqual(latestThatFit(['aaaa', 'bbbbbbbb'], 5), ['bbbbbbbb']);
    assert.deepEqual(latestThatFit([], 5), []);
  });
});
