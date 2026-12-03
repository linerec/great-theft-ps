// SPDX-License-Identifier: AGPL-3.0-only
//
// The Settings view without a browser: which place an address names (#settings/keys), and what a search across the panes
// shows. The page's own run (`npm run e2e`) checks the same through the real elements.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashOf, isPane, PANES, parseHash, searchSettings, searchWords, type SearchEntry } from '../web/settings-logic.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the address of a place', () => {
  it('names a pane of Settings after the slash, in any case', () => {
    assert.deepEqual(parseHash('#settings/keys'), { view: 'settings', pane: 'paneKeys' });
    assert.deepEqual(parseHash('settings/mouse'), { view: 'settings', pane: 'paneMouse' });
    assert.deepEqual(parseHash('#Settings/Advanced'), { view: 'settings', pane: 'paneAdvanced' });
  });

  it('keeps #settings working: Settings, and no pane said', () => {
    assert.deepEqual(parseHash('#settings'), { view: 'settings', pane: null });
    assert.deepEqual(parseHash('#settings/'), { view: 'settings', pane: null });
    assert.deepEqual(parseHash('#settings/no-such-pane'), { view: 'settings', pane: null });
  });

  it('names the other two views', () => {
    assert.deepEqual(parseHash('#ps5'), { view: 'ps5', pane: null });
    assert.deepEqual(parseHash('#lab'), { view: 'lab', pane: null });
  });

  it('leaves alone what is not a place: a login token, an invitation, nothing, more than one slash', () => {
    for (const other of ['', '#', '#token=abc', '#invite=abc/def', '#settingsx', '#settings/keys/more', '#lab/keys', '#keys']) assert.equal(parseHash(other), null, other);
  });

  it('writes an address that reads back as the same place, for every pane', () => {
    for (const p of PANES) assert.deepEqual(parseHash(hashOf('settings', p.id)), { view: 'settings', pane: p.id });
    assert.equal(hashOf('settings', 'paneKeys'), '#settings/keys');
    assert.equal(hashOf('ps5', 'paneKeys'), '#ps5');
    assert.equal(hashOf('lab', 'paneGeneral'), '#lab');
    assert.equal(isPane('paneMouse'), true);
    assert.equal(isPane('paneInput'), false);
  });

  it('knows exactly the panes the page has, in the order of its menu, each with its name for the search results', () => {
    const html = readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
    const menu = [...html.matchAll(/<button type="button" data-pane="(\w+)"/g)].map((m) => m[1]);
    const panes = [...html.matchAll(/<div id="(\w+)" class="pane"/g)].map((m) => m[1]);
    const titled = [...html.matchAll(/<div id="(\w+)" class="pane"[^>]*>\s*<h3 class="pane-title"/g)].map((m) => m[1]);
    const ids = PANES.map((p) => p.id);
    assert.deepEqual(menu, ids);
    assert.deepEqual(panes, ids);
    assert.deepEqual(titled, ids);
    // The link in the key layout panel goes to an address that exists.
    assert.match(html, /<a href="#settings\/keys">/);
  });
});

describe('the search of Settings', () => {
  // A small Settings: two panes, headings under them, controls under the headings, and a paragraph with no words of its own.
  const entries: SearchEntry[] = [
    { pane: 'paneGeneral', text: 'General' }, //                                       0
    { pane: 'paneGeneral', text: 'Screen color  Auto Light Dark', under: 0 }, //        1
    { pane: 'paneGeneral', text: '', under: 1 }, //                                     2  what the heading has under it besides rows
    { pane: 'paneMouse', text: 'Mouse' }, //                                            3
    { pane: 'paneMouse', text: 'Mouse mapping', under: 3 }, //                          4
    { pane: 'paneMouse', text: '', under: 4 }, //                                       5
    { pane: 'paneMouse', text: 'Sensitivity (° per count)', under: 4 }, //              6
    { pane: 'paneMouse', text: 'Speed cap (°/s)', under: 4 }, //                        7
    { pane: 'paneMouse', text: 'In-game settings recorded in the profile', under: 3 }, // 8
    { pane: 'paneMouse', text: 'Inner deadzone', under: 8 }, //                         9
    { pane: 'paneKeys', text: 'Keys' }, //                                              10
    { pane: 'paneKeys', text: 'Press timing', under: 10 }, //                           11
    { pane: 'paneKeys', text: 'Tap length (ms)', under: 11 }, //                        12
    { pane: 'paneKeys', text: '\uB9C8\uC6B0\uC2A4 \uAC10\uB3C4', under: 11 }, // 13  Korean: "mouse sensitivity"
  ];
  const shownAt = (query: string): number[] => searchSettings(entries, query)!.shown.flatMap((on, i) => (on ? [i] : []));

  it('is not a search when the query is empty or only spaces', () => {
    assert.equal(searchSettings(entries, ''), null);
    assert.equal(searchSettings(entries, '   '), null);
    assert.deepEqual(searchWords('  Mouse   SENS '), ['mouse', 'sens']);
  });

  it('shows a found control with its heading and the name of its pane, and hides the rest', () => {
    const r = searchSettings(entries, 'sensitivity')!;
    assert.deepEqual(shownAt('sensitivity'), [3, 4, 6]);
    assert.deepEqual(r.panes, ['paneMouse']);
  });

  it('does not mind the case of either side', () => {
    assert.deepEqual(shownAt('SENSITIVITY'), [3, 4, 6]);
    assert.deepEqual(shownAt('speed CAP'), [3, 4, 7]);
  });

  it('shows the whole section when its heading is found, the part without words included', () => {
    assert.deepEqual(shownAt('mapping'), [3, 4, 5, 6, 7]);
    assert.deepEqual(shownAt('screen color'), [0, 1, 2]);
  });

  it('finds a section by a button in it (its words are the heading\'s)', () => {
    assert.deepEqual(shownAt('dark'), [0, 1, 2]);
  });

  it('shows the whole pane when its name is found', () => {
    assert.deepEqual(shownAt('mouse'), [3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(searchSettings(entries, 'mouse')!.panes, ['paneMouse']);
  });

  it('wants every word, and takes them from the control and from what it is under', () => {
    assert.deepEqual(shownAt('mouse deadzone'), [3, 8, 9]);
    assert.deepEqual(shownAt('keys tap'), [10, 11, 12]);
    assert.deepEqual(shownAt('general deadzone'), []);
  });

  it('groups what it found by pane, in the order of the panes', () => {
    const r = searchSettings(entries, 'p')!;
    assert.deepEqual(r.panes, ['paneMouse', 'paneKeys']);
    assert.deepEqual(shownAt('(ms)'), [10, 11, 12]);
  });

  it('finds Korean, whichever way its letters were put together', () => {
    // "sensitivity" in Korean, written as escapes: Hangul belongs in the dictionary only.
    assert.deepEqual(shownAt('\uAC10\uB3C4'), [10, 11, 13]);
    // The same word as the keyboard of a Mac may hand it over: in separate letters (NFD).
    assert.deepEqual(shownAt('\uAC10\uB3C4'.normalize('NFD')), [10, 11, 13]);
  });

  it('finds nothing: nothing is shown and no pane is named', () => {
    const r = searchSettings(entries, 'zzzz')!;
    assert.deepEqual(r.shown.filter(Boolean), []);
    assert.deepEqual(r.panes, []);
  });

  it('never finds a part by the words it does not have', () => {
    // Entry 2 and 5 have no text: they come only with their heading.
    assert.equal(searchSettings(entries, 'sensitivity')!.shown[5], false);
  });
});
