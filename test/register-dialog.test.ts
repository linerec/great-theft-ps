// SPDX-License-Identifier: AGPL-3.0-only
//
// The registration window (web/index.html, #addDialog) in the order a person can do it in. The 8-digit code from the PS5
// changes after a few minutes, so it comes last: first the console (found by itself when the window opens, see
// web/ps5.ts openAdd and the browser check in web/tester.ts), then the PSN account (needed once), then the code.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const dialog = html.slice(html.indexOf('<dialog id="addDialog"'), html.indexOf('</dialog>', html.indexOf('<dialog id="addDialog"')));

describe('the registration window', () => {
  it('asks for the console first, then the PSN account, and the 8-digit code last', () => {
    const at = (id: string): number => dialog.indexOf(`id="${id}"`);
    for (const id of ['regHost', 'regAddr', 'regAccount', 'psnBox', 'regPin', 'regGo']) assert.ok(at(id) > 0, `${id} is in the window`);
    assert.ok(at('regHost') < at('regAccount'), 'the console before the account');
    assert.ok(at('psnBox') < at('regPin'), 'the Sony login before the code');
    assert.ok(at('regAccount') < at('regPin'), 'the account before the code');
    assert.ok(at('regPin') < at('regGo'), 'the button right after the code');
  });

  it('says where the code is right next to the field, and asks for it with the number keyboard', () => {
    const step = dialog.slice(dialog.indexOf('id="regStepCode"'));
    assert.match(step, /Settings → System → Remote Play → Link Device/);
    assert.match(dialog, /id="regPin"[^>]*inputmode="numeric"/);
  });

  it('can fold the account step away once an account id is saved', () => {
    assert.match(dialog, /<details id="regAccountStep"[^>]*>[\s\S]*id="regAccount"[\s\S]*<\/details>/);
  });

  it('looks for the console when it opens', () => {
    const ps5 = readFileSync(path.join(root, 'web', 'ps5.ts'), 'utf8');
    const openAdd = ps5.slice(ps5.indexOf('export function openAdd'), ps5.indexOf('\n}\n', ps5.indexOf('export function openAdd')));
    assert.match(openAdd, /showModal\(\)[\s\S]*regScan'\)\.click\(\)/);
  });
});
