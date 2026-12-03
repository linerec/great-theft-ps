// SPDX-License-Identifier: AGPL-3.0-only
//
// Every file of the project says its licence at the top (CLAUDE.md): the page's style sheet and its HTML did not.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = new URL('..', import.meta.url).pathname;
const KINDS = /\.(ts|mjs|js|css|html)$/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...files(rel));
    else if (KINDS.test(name)) out.push(rel);
  }
  return out;
}

describe('licence line', () => {
  it('is in the first three lines of every source file', () => {
    const all = ['src', 'web', 'tools', 'test'].flatMap(files);
    assert.ok(all.length > 100, `${all.length} files found`);
    const without = all.filter((f) => !readFileSync(join(ROOT, f), 'utf8').split('\n', 3).join('\n').includes('SPDX-License-Identifier: AGPL-3.0-only'));
    assert.deepEqual(without, []);
  });
});
