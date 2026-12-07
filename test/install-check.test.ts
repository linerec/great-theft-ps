// SPDX-License-Identifier: AGPL-3.0-only
//
// The install check of the owner's status view (web/install-check.ts) and the lines about updates and backups
// (web/owner-status.ts): green where the setup is right, amber with a fix where it is not, nothing to do where nothing can
// be told from the request.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { installChecks, type RequestFacts } from '../web/install-check.ts';
import { describeBackups, describeUpdate } from '../web/owner-status.ts';

afterEach(() => setLang('en'));

const viaProxy: RequestFacts = { secure: true, fromThisComputer: true, realIp: true, host: 'gtp.example.synology.me', hostTrusted: true, hostLocal: false };
const ps5 = { name: 'Living room PS5', state: 'standby' as const, canWake: true };
const levels = (checks: ReturnType<typeof installChecks>): Record<string, string> => Object.fromEntries(checks.map((c) => [c.id, c.level]));

describe('the install check', () => {
  it('is green all through for a server set up as docs/deploy-nas.md says', () => {
    const checks = installChecks({ request: viaProxy, consoles: [ps5], websocket: true });
    assert.deepEqual(levels(checks), { https: 'ok', 'real-ip': 'ok', websocket: 'ok', host: 'ok', console: 'ok', wake: 'ok' });
    assert.ok(checks.every((c) => !c.fix));
  });

  it('is amber with a fix for each thing the proxy does not do, and points at the document', () => {
    const checks = installChecks({ request: { ...viaProxy, secure: false, realIp: false, hostTrusted: false }, consoles: [ps5], websocket: false });
    assert.deepEqual(levels(checks), { https: 'warn', 'real-ip': 'warn', websocket: 'warn', host: 'warn', console: 'ok', wake: 'ok' });
    const fix = (id: string): string => checks.find((c) => c.id === id)!.fix!;
    assert.match(fix('https'), /X-Forwarded-Proto = \$scheme.*docs\/deploy-nas\.md/);
    assert.match(fix('real-ip'), /X-Real-IP = \$remote_addr/);
    assert.match(fix('websocket'), /WebSocket preset/);
    assert.match(fix('host'), /--trust-host gtp\.example\.synology\.me/);
  });

  it('does not blame the proxy when the page was opened on the server itself', () => {
    const local = { secure: false, fromThisComputer: true, realIp: false, host: '127.0.0.1', hostTrusted: false, hostLocal: true };
    assert.deepEqual(levels(installChecks({ request: local, consoles: [ps5], websocket: true })), { https: 'info', 'real-ip': 'info', websocket: 'ok', host: 'info', console: 'ok', wake: 'ok' });
  });

  it('says what to do about a console that does not answer, or cannot be woken, or is missing', () => {
    const absent = installChecks({ request: viaProxy, consoles: [{ ...ps5, state: 'absent' }], websocket: true });
    assert.equal(levels(absent).console, 'warn');
    assert.match(absent.find((c) => c.id === 'wake')!.fix!, /Enable Turning On PS5 from Network/);
    assert.equal(levels(installChecks({ request: viaProxy, consoles: [{ ...ps5, canWake: false }], websocket: true })).wake, 'warn');
    assert.equal(levels(installChecks({ request: viaProxy, consoles: [{ ...ps5, state: 'ready' }], websocket: true })).wake, 'info');
    const none = installChecks({ request: viaProxy, consoles: [], websocket: null });
    assert.equal(levels(none).console, 'warn');
    assert.equal(levels(none).websocket, 'info', 'still trying');
    assert.equal(none.find((c) => c.id === 'wake'), undefined);
  });

  it('speaks Korean when the page does', () => {
    setLang('ko');
    assert.match(installChecks({ request: viaProxy, consoles: [ps5], websocket: true })[0]!.text, /HTTPS로 왔습니다/);
  });
});

describe('the lines about updates and backups', () => {
  it('says when a new version waits for the game to end, and when nothing is known', () => {
    assert.equal(describeUpdate({ supervised: true, log: [], refused: [], waiting: { commit: '3333333b', why: 'playing' } }), 'A new version (3333333b) waits until nobody is playing.');
    assert.equal(describeUpdate({ supervised: true, log: [], refused: [], waiting: null }), 'Nothing waiting.');
    assert.match(describeUpdate({ supervised: false, log: [], refused: [], waiting: null }), /^Not kept up to date/);
  });

  it('says why there are no automatic backups', () => {
    assert.match(describeBackups({ off: 'no-passphrase', last: null, count: 0, keep: 7 }), /GTP_BACKUP_PASSPHRASE is not set/);
    assert.match(describeBackups({ off: 'weak-passphrase', last: null, count: 0, keep: 7 }), /shorter than 10/);
    assert.match(describeBackups({ off: null, last: null, count: 0, keep: 7 }), /within the hour/);
    assert.match(describeBackups({ off: null, last: '2026-12-07T15:00:00.000Z', count: 3, keep: 7 }), /^Last automatic backup .* \(3 kept, at most 7\)\.$/);
  });
});
