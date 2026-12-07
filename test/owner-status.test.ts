// SPDX-License-Identifier: AGPL-3.0-only
//
// The owner's view of the server (GET /api/owner/status) and the backup download (POST /api/owner/backup): only for the
// owner, read only, and nothing in them that the owner does not already see (no token from the updater's log, no keys).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { decryptBackup } from '../src/console/backup.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { AccountStore } from '../src/bridge/accounts.ts';
import { Backups } from '../src/bridge/backups.ts';
import { readDeploy, redact } from '../src/bridge/owner-status.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { FakeLink } from './support/fake-link.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const bridges: Bridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-owner-'));
  dirs.push(d);
  return d;
};
const RP_KEY = '00112233445566778899aabbccddeeff';
const REGIST_KEY = '61626364653132330000000000000000'; // "abcde123": the shape a console gives, usable for waking

async function rig(o: { passphrase?: string; trustedHosts?: string[] } = {}) {
  const home = tmp();
  writeFileSync(path.join(home, 'deploy.log'), [
    '[2026-12-07T18:00:00] on 1111111, branch main, checking every 60 s',
    '[2026-12-07T18:00:00] starting the bridge: node src/bridge/main.ts --port 8788 --accounts --token sekrit-token-value',
    '[2026-12-07T19:00:00] new version 2222222a (running 11111111): trying it on the side first',
    '[2026-12-07T19:00:30] 2222222a does not start (it stopped by itself). Staying on 11111111 until the branch moves on',
    '[2026-12-07T19:10:00] a new version (3333333b) is waiting for the stream to end',
  ].join('\n') + '\n');
  writeFileSync(path.join(home, 'bad-commits.txt'), '2222222abcdef0123456789abcdef0123456789a\n');
  const store = new ConsoleStore(path.join(home, 'consoles.json'));
  store.merge({ version: 1, consoles: [{ mac: '0123456789ab', nickname: 'Living room PS5', target: 'ps5-1', host: '192.168.1.20', registeredAt: '2026-11-01T00:00:00.000Z', rpKey: RP_KEY, registKey: REGIST_KEY, accountId: 'AgEAAAAAAAA=' }] });
  const accounts = new AccountStore({ dir: path.join(home, 'accounts'), scryptCost: { n: 1024, r: 8, p: 1 } });
  await accounts.acceptInvite(accounts.invite('owner', { role: 'owner' }).code, 'owner-password');
  await accounts.acceptInvite(accounts.invite('kid', { dailyMinutes: 60 }).code, 'kid-password-1');
  accounts.addUsage('kid', 900);
  accounts.grantExtra('kid', 15);
  const backups = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: o.passphrase });
  const bridge = await startBridge({
    host: '127.0.0.1', port: 0, root, accounts, store, createLink: () => new FakeLink(),
    ...(o.trustedHosts ? { trustedHosts: o.trustedHosts } : {}),
    api: {
      home, backups,
      discover: async () => ({ hosts: [{ address: '192.168.1.20', state: 'standby', statusCode: 620, hostId: '0123456789AB', hostName: 'Living room PS5', hostType: 'PS5', isPs5: true, target: 'ps5-1' }] }) as never,
    },
  });
  bridges.push(bridge);
  const base = `http://127.0.0.1:${bridge.port}`;
  const call = async (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...h }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, text, headers: res.headers };
  };
  const session = async (name: string, password: string): Promise<string> => {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) });
    return /gtp_session=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')![1]!;
  };
  return { bridge, home, backups, accounts, call, session, cookie: (s: string) => ({ Cookie: `gtp_session=${s}` }) };
}

describe('the owner\'s status view', () => {
  it('is for the owner only: a member and somebody not logged in are refused, for the view and the download', async () => {
    const r = await rig({ passphrase: 'a long family passphrase' });
    const kid = r.cookie(await r.session('kid', 'kid-password-1'));
    assert.equal((await r.call('GET', '/api/owner/status', undefined, kid)).status, 403);
    assert.equal((await r.call('GET', '/api/owner/status')).status, 401);
    assert.equal((await r.call('POST', '/api/owner/backup', { passphrase: 'a long family passphrase' }, kid)).status, 403);
    assert.equal((await r.call('POST', '/api/owner/backup', { passphrase: 'a long family passphrase' })).status, 401);
    assert.equal((await r.call('GET', '/api/owner/anything-else', undefined, kid)).status, 403, 'everything under /api/owner/');
  });

  it('shows the version, a waiting update and why, the updater\'s last lines without the token, refused commits, the console, minutes and backups', async () => {
    const r = await rig({ passphrase: 'a long family passphrase' });
    r.backups.runIfDue();
    const owner = r.cookie(await r.session('owner', 'owner-password'));
    const s = await r.call('GET', '/api/owner/status', undefined, owner);
    assert.equal(s.status, 200);
    assert.deepEqual(s.data.deploy.waiting, { commit: '3333333b', why: 'playing' });
    assert.equal(s.data.deploy.supervised, true);
    assert.equal(s.data.deploy.log.length, 5);
    assert.deepEqual(s.data.deploy.refused, ['2222222a']);
    assert.ok(!s.text.includes('sekrit-token-value'), 'the token in the log is blanked');
    assert.match(s.data.deploy.log[1], /--token \*\*\*/);
    assert.deepEqual(s.data.consoles, [{ name: 'Living room PS5', state: 'standby', canWake: true }]);
    const kid = s.data.people.find((p: { name: string }) => p.name === 'kid');
    assert.deepEqual(kid, { name: 'kid', role: 'member', usedSeconds: 900, allowedMinutes: 75, remainingSeconds: 60 * 60 });
    assert.equal(s.data.backups.off, null);
    assert.equal(s.data.backups.count, 1);
    assert.ok(Date.parse(s.data.backups.last) > 0);
    assert.equal(s.data.playing, null);
    for (const secret of [RP_KEY, REGIST_KEY, 'AgEAAAAAAAA=', 'scrypt$']) assert.ok(!s.text.includes(secret), `${secret} is not in the view`);
  });

  it('says that there are no automatic backups without a passphrase', async () => {
    const r = await rig();
    const owner = r.cookie(await r.session('owner', 'owner-password'));
    const s = await r.call('GET', '/api/owner/status', undefined, owner);
    assert.equal(s.data.backups.off, 'no-passphrase');
    assert.equal(s.data.backups.last, null);
  });

  it('reads the install from the request: HTTPS and X-Real-IP from the proxy, and the host name it was asked under', async () => {
    const r = await rig({ trustedHosts: ['gtp.example.synology.me'] });
    const owner = r.cookie(await r.session('owner', 'owner-password'));
    const plain = await r.call('GET', '/api/owner/status', undefined, owner);
    assert.deepEqual(plain.data.request, { secure: false, fromThisComputer: true, realIp: false, host: '127.0.0.1', hostTrusted: false, hostLocal: true });
    // As the proxy passes it on (fetch may not set Host, so a plain request).
    const proxied = await new Promise<{ status: number; data: any }>((resolve, reject) => {
      const q = request({ host: '127.0.0.1', port: r.bridge.port, path: '/api/owner/status', headers: { ...owner, 'X-Forwarded-Proto': 'https', 'X-Real-IP': '203.0.113.9', Host: 'gtp.example.synology.me' } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, data: JSON.parse(text) }));
      });
      q.on('error', reject);
      q.end();
    });
    assert.equal(proxied.status, 200);
    assert.deepEqual(proxied.data.request, { secure: true, fromThisComputer: true, realIp: true, host: 'gtp.example.synology.me', hostTrusted: true, hostLocal: false });
  });

  it('says who is playing now', async () => {
    const r = await rig();
    const kidSession = await r.session('kid', 'kid-password-1');
    const ws = new WebSocket(`ws://127.0.0.1:${r.bridge.port}/ws`, { headers: { Cookie: `gtp_session=${kidSession}` } } as never);
    const ready = new Promise<void>((resolve) => (ws.onmessage = (e) => typeof e.data === 'string' && JSON.parse(e.data).type === 'ready' && resolve()));
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', client: 'test' }));
    await ready;
    const owner = r.cookie(await r.session('owner', 'owner-password'));
    const s = await r.call('GET', '/api/owner/status', undefined, owner);
    assert.equal(s.data.playing.name, 'kid');
    assert.ok(s.data.playing.remainingSeconds > 0);
    const closed = new Promise((resolve) => (ws.onclose = resolve));
    ws.close();
    await closed;
  });
});

describe('the backup download', () => {
  it('gives the owner an encrypted copy for the passphrase typed in the page, and refuses a short one', async () => {
    const r = await rig();
    const owner = r.cookie(await r.session('owner', 'owner-password'));
    assert.equal((await r.call('POST', '/api/owner/backup', { passphrase: 'short' }, owner)).status, 400);
    const d = await r.call('POST', '/api/owner/backup', { passphrase: 'typed in the page 123' }, owner);
    assert.equal(d.status, 200);
    assert.match(d.headers.get('content-disposition') ?? '', /^attachment; filename="gtp-backup-\d{4}-\d{2}-\d{2}\.gtpbackup"$/);
    assert.equal(d.headers.get('cache-control'), 'no-store');
    for (const secret of [RP_KEY, REGIST_KEY, 'scrypt$']) assert.ok(!d.text.includes(secret));
    const copy = decryptBackup(d.text, 'typed in the page 123') as { consoles: unknown[]; accounts: { users: unknown[] } };
    assert.equal(copy.consoles.length, 1);
    assert.equal(copy.accounts.users.length, 2);
  });
});

describe('reading the updater\'s files', () => {
  it('knows of no waiting version after the bridge restarted on it, and nothing at all without an updater', () => {
    const home = tmp();
    writeFileSync(path.join(home, 'deploy.log'), '[t] a new version (3333333b) is waiting for the stream to end\n[t] now on 3333333b: restarting\n');
    assert.equal(readDeploy(home).waiting, null);
    assert.deepEqual(readDeploy(tmp()), { supervised: false, log: [], refused: [], waiting: null });
  });

  it('blanks tokens, invitation codes and passphrases in a line', () => {
    assert.equal(redact('node main.ts --token abc123 --x'), 'node main.ts --token *** --x');
    assert.equal(redact('open https://x/#invite=CODE and #token=T'), 'open https://x/#invite=*** and #token=***');
    assert.equal(redact('GTP_PASSPHRASE=hunter2'), 'GTP_PASSPHRASE=***');
  });
});
