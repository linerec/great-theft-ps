// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { makeGuard } from '../src/bridge/guard.ts';

describe('the guard against errors nothing caught', () => {
  it('writes the error down and does not end the process for one', () => {
    const lines: string[] = [];
    const exits: number[] = [];
    const guard = makeGuard({ log: (l) => lines.push(l), exit: (c) => exits.push(c), now: () => 0 });
    guard('unhandledRejection', new TypeError('Cannot read properties of null'));
    assert.equal(exits.length, 0);
    assert.match(lines[0]!, /unhandledRejection/);
    assert.match(lines[0]!, /Cannot read properties of null/);
  });

  it('ends a process that keeps failing: five within a minute, not five spread over an evening', () => {
    let t = 0;
    const exits: number[] = [];
    const guard = makeGuard({ log: () => {}, exit: (c) => exits.push(c), now: () => t });
    for (let i = 0; i < 8; i++) {
      t += 30_000; // one every half minute: never more than two in a minute
      guard('uncaughtException', new Error('now and then'));
    }
    assert.equal(exits.length, 0);
    for (let i = 0; i < 3; i++) { // with the two of the last minute that makes five
      t += 100;
      guard('uncaughtException', 'again');
    }
    assert.deepEqual(exits, [1]);
  });
});
