// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { e2ePageUrl, workerAsked, workerDrew } from '../tools/e2e-url.mjs';

describe('the address of a browser run', () => {
  it('is the page with what it is to do, and nothing else unless the worker is asked for', () => {
    assert.equal(e2ePageUrl('http://127.0.0.1:8788/', 'e2e=1', {}), 'http://127.0.0.1:8788/?e2e=1');
    assert.equal(e2ePageUrl('http://127.0.0.1:8788/', 'e2e=look', { E2E_WORKER: '0' }), 'http://127.0.0.1:8788/?e2e=look');
    assert.equal(e2ePageUrl('http://127.0.0.1:8788/', 'e2e=1', { E2E_WORKER: '' }), 'http://127.0.0.1:8788/?e2e=1');
  });

  it('asks the page for the worker with E2E_WORKER=1', () => {
    assert.equal(workerAsked({ E2E_WORKER: '1' }), true);
    assert.equal(workerAsked({}), false);
    assert.equal(e2ePageUrl('http://127.0.0.1:8788/', 'e2e=1', { E2E_WORKER: '1' }), 'http://127.0.0.1:8788/?e2e=1&worker=1');
  });

  it('takes a run for the worker\'s only when the page said so in a check that passed', () => {
    assert.equal(workerDrew(['ok   connected and authenticated', 'ok   the picture is drawn by a worker, on a canvas laid exactly over the stage (1006x566)']), true);
    assert.equal(workerDrew(['ok   connected and authenticated', 'ok   PNG video frames reach the canvas (30 decoded)']), false, 'the page drew the picture itself');
    assert.equal(workerDrew(['FAIL the picture is drawn by a worker, on a canvas laid exactly over the stage']), false);
    assert.equal(workerDrew(undefined), false);
  });
});
