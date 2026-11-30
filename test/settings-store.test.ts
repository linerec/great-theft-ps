// SPDX-License-Identifier: AGPL-3.0-only
//
// Keeping each person's settings of the page (the profile in use, their own key layout) on the server, so that they are there
// the next day and on another computer: the file, whose they are, and what is refused.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { defaultProfile, gta6Profile } from '../src/engine/profile.ts';
import { AccountStore } from '../src/bridge/accounts.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { MAX_PEOPLE, SettingsStore } from '../src/bridge/settings-store.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { FakeLink } from './support/fake-link.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const bridges: Bridge[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-settings-'));
  dirs.push(d);
  return d;
};
after(async () => {
  for (const b of bridges) await b.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

describe('the file of settings', () => {
  it('keeps one entry per person, replaces it, and is there after a restart, readable by this user only', () => {
    const dir = path.join(tmp(), 'settings');
    const s = new SettingsStore(dir, () => Date.parse('2026-11-29T10:00:00Z'));
    assert.equal(s.get('kid'), null);
    s.put('kid', { profile: defaultProfile(), customLayers: null });
    s.put('owner', { profile: gta6Profile(), customLayers: defaultProfile().layers });
    s.put('kid', { profile: gta6Profile(), customLayers: null });
    const again = new SettingsStore(dir);
    assert.equal(again.get('kid')?.profile.game.name, 'GTA VI');
    assert.equal(again.get('kid')?.savedAt, '2026-11-29T10:00:00.000Z');
    assert.equal(again.get('owner')?.customLayers?.[0]?.name, 'default');
    if (process.platform !== 'win32') assert.equal(statSync(again.file).mode & 0o777, 0o600);
  });

  it('starts empty from a damaged file instead of stopping', () => {
    const dir = path.join(tmp(), 'settings');
    const s = new SettingsStore(dir);
    writeFileSync(s.file, '{ not json');
    const again = new SettingsStore(dir);
    assert.equal(again.get('kid'), null);
    assert.ok(again.put('kid', { profile: defaultProfile(), customLayers: null }));
    assert.equal(new SettingsStore(dir).get('kid')?.profile.game.name, 'Default');
  });

  it('has room for a bounded number of people', () => {
    const s = new SettingsStore(path.join(tmp(), 'settings'));
    for (let i = 0; i < MAX_PEOPLE; i++) assert.ok(s.put(`p${i}`, { profile: defaultProfile(), customLayers: null }));
    assert.equal(s.put('one-too-many', { profile: defaultProfile(), customLayers: null }), null);
    assert.ok(s.put('p0', { profile: gta6Profile(), customLayers: null }), 'somebody who is there can still save');
  });
});

describe('the settings API', () => {
  async function rig(): Promise<{ call(method: string, url: string, body?: unknown, as?: string): Promise<{ status: number; data: any }>; owner: string; kid: string }> {
    const dir = tmp();
    const accounts = new AccountStore({ dir: path.join(dir, 'accounts'), scryptCost: { n: 1024, r: 8, p: 1 } });
    await accounts.acceptInvite(accounts.invite('owner', { role: 'owner' }).code, 'owner-password');
    await accounts.acceptInvite(accounts.invite('kid', { dailyMinutes: 30 }).code, 'kid-password-1');
    const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, accounts, settings: new SettingsStore(path.join(dir, 'settings')), store: new ConsoleStore(path.join(dir, 'consoles.json')), createLink: () => new FakeLink() });
    bridges.push(bridge);
    const base = `http://127.0.0.1:${bridge.port}`;
    const call = async (method: string, url: string, body?: unknown, as?: string): Promise<{ status: number; data: any }> => {
      const res = await fetch(base + url, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(as ? { Cookie: `gtp_session=${as}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    };
    const login = async (name: string, password: string): Promise<string> => {
      const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) });
      return /gtp_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
    };
    return { call, owner: await login('owner', 'owner-password'), kid: await login('kid', 'kid-password-1') };
  }

  it('needs a login', async () => {
    const r = await rig();
    assert.equal((await r.call('GET', '/api/settings')).status, 401);
    assert.equal((await r.call('PUT', '/api/settings', { profile: defaultProfile() })).status, 401);
  });

  it('gives each person their own back, and nobody another\'s', async () => {
    const r = await rig();
    assert.deepEqual((await r.call('GET', '/api/settings', undefined, r.kid)).data, { settings: null });
    const own = defaultProfile();
    own.layers[0]!.bindings.KeyJ = 'btn:cross';
    const put = await r.call('PUT', '/api/settings', { profile: gta6Profile(), customLayers: own.layers }, r.kid);
    assert.equal(put.status, 200);
    const mine = (await r.call('GET', '/api/settings', undefined, r.kid)).data.settings;
    assert.equal(mine.profile.game.name, 'GTA VI');
    assert.equal(mine.profile.layers[0].bindings.KeyQ, 'btn:r1');
    assert.equal(mine.customLayers[0].bindings.KeyJ, 'btn:cross');
    assert.equal(mine.savedAt, put.data.savedAt);
    assert.deepEqual((await r.call('GET', '/api/settings', undefined, r.owner)).data, { settings: null });
    await r.call('PUT', '/api/settings', { profile: defaultProfile() }, r.owner);
    assert.equal((await r.call('GET', '/api/settings', undefined, r.kid)).data.settings.profile.game.name, 'GTA VI', 'the owner saving theirs does not touch the kid\'s');
    assert.equal((await r.call('GET', '/api/settings', undefined, r.owner)).data.settings.customLayers, null);
  });

  it('refuses what is not a profile, keeps only what a profile has, and refuses a body that is too large', async () => {
    const r = await rig();
    assert.equal((await r.call('PUT', '/api/settings', {}, r.kid)).status, 400);
    assert.equal((await r.call('PUT', '/api/settings', { profile: { ...defaultProfile(), schema: 7 } }, r.kid)).status, 400);
    assert.equal((await r.call('PUT', '/api/settings', { profile: defaultProfile(), customLayers: [{ name: 'nonsense' }] }, r.kid)).status, 400);
    assert.deepEqual((await r.call('GET', '/api/settings', undefined, r.kid)).data, { settings: null }, 'nothing was kept of the refused ones');
    await r.call('PUT', '/api/settings', { profile: { ...defaultProfile(), smuggled: 'x'.repeat(100) } }, r.kid);
    assert.equal('smuggled' in (await r.call('GET', '/api/settings', undefined, r.kid)).data.settings.profile, false);
    // Too large a body is cut off: an answer that says so, or the connection closed, but never kept.
    const big = await r.call('PUT', '/api/settings', { profile: { ...defaultProfile(), author: 'x'.repeat(80 * 1024) } }, r.kid).catch(() => ({ status: 0, data: null }));
    assert.notEqual(big.status, 200);
    assert.notEqual((await r.call('GET', '/api/settings', undefined, r.kid)).data.settings.profile.author.length, 80 * 1024);
    assert.equal((await r.call('DELETE', '/api/settings', undefined, r.kid)).status, 405);
  });
});
