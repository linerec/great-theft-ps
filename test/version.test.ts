// SPDX-License-Identifier: AGPL-3.0-only
//
// The build number: package.json's first two numbers and the number of commits, so that each push shows as a larger one.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readVersion, versionNumber } from '../src/bridge/version.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the build number', () => {
  it('is the commit count behind the two numbers of package.json', () => {
    assert.equal(versionNumber('0.2.0', 68), '0.2.68');
    assert.equal(versionNumber('1.10.7', 5), '1.10.5');
  });

  it('keeps package.json as it is when there is no usable count', () => {
    assert.equal(versionNumber('0.2.0', null), '0.2.0');
    assert.equal(versionNumber('0.2.0', Number.NaN), '0.2.0');
    assert.equal(versionNumber('0.2.0', 0), '0.2.0');
    assert.equal(versionNumber('', 9), '0.0.0');
    assert.equal(versionNumber('beta', 9), 'beta');
  });

  it('reads the commit, its subject and the count from git', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gtp-version-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.0' }));
    const seen: string[] = [];
    const v = readVersion(
      dir,
      (...args) => {
        seen.push(args[0]!);
        return args[0] === 'log' ? 'abc1234\tFix the thing\n' : '42\n';
      },
      new Date('2026-11-30T12:00:00Z'),
    );
    assert.deepEqual(v, { number: '0.3.42', commit: 'abc1234', subject: 'Fix the thing', startedAt: '2026-11-30T12:00:00.000Z' });
    assert.deepEqual(seen, ['log', 'rev-list']);
  });

  it('still has a number outside a git clone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gtp-version-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.0' }));
    const v = readVersion(dir, () => {
      throw new Error('not a git repository');
    });
    assert.equal(v.number, '0.3.0');
    assert.equal(v.commit, '');
  });

  it('is larger than the one in package.json on this very repository', () => {
    const v = readVersion(repo);
    assert.match(v.number, /^\d+\.\d+\.\d+$/);
    assert.ok(Number(v.number.split('.')[2]) > 1);
  });
});
