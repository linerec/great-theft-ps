// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Backlog } from '../src/bridge/backlog.ts';

describe('the media backlog time budget', () => {
  it('keeps the old limit for the first second, in which the line is only being measured', () => {
    const b = new Backlog();
    assert.equal(b.sample(0, 0), false);
    // A stream starts with its largest frame and frames behind it, on a line nothing is known about yet.
    b.wrote(600_000, true);
    b.wrote(400_000);
    assert.equal(b.sample(1_000_000, 100), false);
    assert.equal(b.sample(1_500_000, 999), false);
    assert.equal(b.sample(1_500_001, 999), true);
    // After it, with a line that carried next to nothing: the smallest limit.
    assert.equal(b.sample(1_000_000, 1000), true);
    const idle = new Backlog();
    idle.sample(0, 0);
    assert.equal(idle.sample(128 * 1024, 1000), false, 'a few frames always fit');
    assert.equal(idle.sample(128 * 1024 + 1, 1000), true);
  });

  it('allows a large key frame on a fast line but keeps an absolute byte ceiling', () => {
    const b = new Backlog();
    b.sample(0, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(800_000);
      b.sample(0, t);
    }
    b.wrote(1_000_000);
    assert.equal(b.sample(1_000_000, 3000), false, 'a single burst is below half a second at this rate');
    b.wrote(500_001);
    assert.equal(b.sample(1_500_001, 3000), true, 'even a fast line cannot grow an unbounded queue');
  });

  it('measures bytes drained, rather than the faster rate being written', () => {
    const b = new Backlog();
    let queued = 0;
    b.sample(queued, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(100_000);
      queued += 50_000;
      b.sample(queued, t);
    }
    assert.equal(b.sample(queued, 3000), true, '4 Mbit/s cannot clear this backlog in time');
    assert.equal(b.sample(300_000, 3000), true, 'dropping begins well before the old 1.5 MB limit');
    assert.equal(b.sample(240_000, 3000), false, 'half a second of what the line carries fits');
  });

  it('uses about half a second between the smallest limit and the absolute ceiling', () => {
    const b = new Backlog();
    b.sample(0, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(200_000);
      b.sample(0, t);
    }
    assert.equal(b.sample(900_000, 3000), false, '450 ms at 2 MB/s fits');
    assert.equal(b.sample(1_100_000, 3000), true, '550 ms at 2 MB/s is too much');
  });

  it('smooths short bursts but reduces its budget during a stall and recovers after it drains', () => {
    const b = new Backlog();
    b.sample(0, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(400_000);
      b.sample(0, t);
    }
    b.wrote(300_000);
    assert.equal(b.sample(300_000, 3016), false, 'one short interval with no drain is smoothed');
    for (let t = 3116; t <= 5016; t += 100) b.sample(300_000, t);
    assert.equal(b.sample(300_000, 5016), true, 'a stall counts even when no new frames were written');
    assert.equal(b.sample(0, 5116), false, 'an empty buffer can resume immediately');
    assert.equal(b.sample(128 * 1024, 5116), false, 'the burst allowance survives a stall');
  });

  it('lets a key frame wait whole, counts only what is behind it, and takes the allowance back as it leaves', () => {
    const b = new Backlog();
    let queued = 0;
    b.sample(0, 0);
    // A line that carries 1 MB/s with something always waiting: half a second is 500 000 bytes.
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(100_000);
      queued = 50_000;
      b.sample(queued, t);
    }
    assert.equal(b.sample(510_000, 3000), true, 'without a key frame 510 000 bytes are too much');
    assert.equal(b.sample(50_000, 3000), false);
    b.wrote(800_000, true);
    assert.equal(b.sample(850_000, 3000), false, 'the key frame may wait whole behind the 50 000 before it');
    // 100 ms on, 100 000 bytes left (the 50 000 in front and 50 000 of the key frame); 400 000 bytes of frames came behind it.
    b.wrote(400_000);
    assert.equal(b.sample(1_150_000, 3100), false, '750 000 of the key frame and 400 000 behind it');
    b.wrote(200_000);
    assert.equal(b.sample(1_350_000, 3100), true, '600 000 behind it are more than half a second');
    // The line goes on carrying 1 MB/s and nothing new is written: under a second later the key frame has left.
    queued = 1_350_000;
    for (let t = 3200; t <= 4000; t += 100) b.sample((queued -= 100_000), t);
    assert.equal(b.sample(490_000, 4000), false);
    assert.equal(b.sample(510_000, 4000), true, 'the limit is the plain one again');
  });

  it('does not take a long round trip for a queue: what is in flight is allowed on top', () => {
    // 8 Mbit/s over a way round of 600 ms: 600 000 bytes are always sent and not yet acknowledged, with nothing waiting.
    const b = new Backlog();
    b.sample(600_000, 0, 600);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(100_000);
      b.sample(600_000, t, 600);
    }
    assert.equal(b.sample(600_000, 3000, 600), false, 'the usual flight is not a backlog');
    assert.equal(b.sample(600_000, 3000), true, 'in a queue the same amount would be 600 ms of waiting');
    assert.equal(b.sample(600_000 + 510_000, 3000, 600), true, 'and more than half a second on top of the flight is too much');
  });

  it('says how long what waits takes to leave at the measured rate', () => {
    const b = new Backlog();
    b.sample(0, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(100_000);
      b.sample(0, t);
    }
    assert.ok(Math.abs(b.drainMs(500_000) - 500) < 5, String(b.drainMs(500_000)));
    assert.equal(b.drainMs(0), 0);
    assert.ok(new Backlog().drainMs(1_000_000) > 10_000, 'a line nothing is known about is taken to be slow');
  });

  it('retains writes across samples at the same instant', () => {
    const b = new Backlog();
    b.sample(0, 0);
    for (let t = 100; t <= 3000; t += 100) {
      b.wrote(200_000);
      b.sample(200_000, t - 100);
      b.wrote(200_000);
      b.sample(400_000, t - 100);
      b.sample(0, t);
    }
    assert.equal(b.sample(500_000, 3000), false, 'both writes contribute to the delivered rate');
  });
});
