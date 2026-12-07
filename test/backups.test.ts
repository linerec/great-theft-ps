// SPDX-License-Identifier: AGPL-3.0-only
//
// The daily encrypted copies of the registrations and accounts (src/bridge/backups.ts), and putting the accounts of one back
// (AccountStore.restore, what `npm run consoles -- import-accounts` does).

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { decryptBackup } from '../src/console/backup.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { AccountError, AccountStore } from '../src/bridge/accounts.ts';
import { Backups } from '../src/bridge/backups.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-backups-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const RP_KEY = '00112233445566778899aabbccddeeff';
const REGIST_KEY = '61626364656667680000000000000000';
const PASS = 'a long family passphrase';
const DAY = 24 * 3600_000;

async function setUp(clock: { t: number }): Promise<{ home: string; store: ConsoleStore; accounts: AccountStore }> {
  const home = tmp();
  const store = new ConsoleStore(path.join(home, 'consoles.json'));
  store.merge({ version: 1, accountId: 'AgEAAAAAAAA=', consoles: [{ mac: '0123456789ab', nickname: 'Living room PS5', target: 'ps5-1', host: '192.168.1.20', registeredAt: '2026-11-01T00:00:00.000Z', rpKey: RP_KEY, registKey: REGIST_KEY, accountId: 'AgEAAAAAAAA=' }] });
  const accounts = new AccountStore({ dir: path.join(home, 'accounts'), scryptCost: { n: 1024, r: 8, p: 1 }, now: () => clock.t });
  await accounts.acceptInvite(accounts.invite('owner', { role: 'owner' }).code, 'owner-password');
  await accounts.acceptInvite(accounts.invite('kid', { dailyMinutes: 60 }).code, 'kid-password-1');
  accounts.addUsage('kid', 600);
  return { home, store, accounts };
}

describe('daily backups', () => {
  it('writes one encrypted copy a day of the consoles and the accounts, with no key or hash readable in it', async () => {
    const clock = { t: Date.UTC(2026, 11, 7, 15) };
    const { home, store, accounts } = await setUp(clock);
    const b = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: PASS, now: () => clock.t });
    const file = b.runIfDue();
    assert.ok(file);
    assert.equal(path.basename(file), 'gtp-backup-2026-12-07.gtpbackup');
    assert.equal(b.runIfDue(), null, 'once a day');
    const text = readFileSync(file, 'utf8');
    for (const secret of [RP_KEY, REGIST_KEY, 'scrypt$', 'AgEAAAAAAAA=', 'kid-password-1', '192.168.1.20']) assert.ok(!text.includes(secret), `${secret} is not readable in the file`);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    const copy = decryptBackup(text, PASS) as { consoles: Array<{ rpKey: string }>; accounts: { users: Array<{ name: string; password: string }>; usage: Record<string, Record<string, number>> } };
    assert.equal(copy.consoles[0]!.rpKey, RP_KEY);
    assert.deepEqual(copy.accounts.users.map((u) => u.name), ['owner', 'kid']);
    assert.match(copy.accounts.users[0]!.password, /^scrypt\$/);
    assert.equal(copy.accounts.usage['2026-12-07']!.kid, 600);
    // The console part is what `npm run consoles -- import` reads: it goes into another store as it is.
    const other = new ConsoleStore(path.join(tmp(), 'consoles.json'));
    assert.equal(other.merge(copy).added.length, 1);
  });

  it('keeps the newest 7 and removes older ones', async () => {
    const clock = { t: Date.UTC(2026, 11, 1, 15) };
    const { home, store, accounts } = await setUp(clock);
    const b = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: PASS, now: () => clock.t });
    for (let i = 0; i < 10; i++) {
      assert.ok(b.runIfDue());
      clock.t += DAY;
    }
    const files = readdirSync(path.join(home, 'backups')).sort();
    assert.equal(files.length, 7);
    assert.equal(files[0], 'gtp-backup-2026-12-04.gtpbackup');
    assert.equal(files[6], 'gtp-backup-2026-12-10.gtpbackup');
    assert.equal(b.list()[0]!.day, '2026-12-10', 'newest first');
  });

  it('writes nothing without a passphrase, or with one too short, and says why', async () => {
    const clock = { t: Date.UTC(2026, 11, 7, 15) };
    const { home, store, accounts } = await setUp(clock);
    const none = new Backups({ dir: path.join(home, 'backups'), store, accounts, now: () => clock.t });
    assert.equal(none.off, 'no-passphrase');
    assert.equal(none.runIfDue(), null);
    const weak = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: 'short', now: () => clock.t });
    assert.equal(weak.off, 'weak-passphrase');
    assert.equal(weak.runIfDue(), null);
    assert.deepEqual(none.list(), []);
  });

  it('waits while somebody plays', async () => {
    const clock = { t: Date.UTC(2026, 11, 7, 15) };
    const { home, store, accounts } = await setUp(clock);
    let playing = true;
    const b = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: PASS, busy: () => playing, now: () => clock.t });
    assert.equal(b.runIfDue(), null);
    playing = false;
    assert.ok(b.runIfDue());
  });
});

describe('putting the accounts of a backup back', () => {
  it('restores the people with their passwords into an empty folder, and refuses to replace accounts unless forced', async () => {
    const clock = { t: Date.UTC(2026, 11, 7, 15) };
    const { home, store, accounts } = await setUp(clock);
    const b = new Backups({ dir: path.join(home, 'backups'), store, accounts, passphrase: PASS, now: () => clock.t });
    const copy = decryptBackup(readFileSync(b.runIfDue()!, 'utf8'), PASS) as { accounts: unknown };
    const dir = path.join(tmp(), 'accounts');
    assert.equal(AccountStore.restore(dir, copy.accounts), 2);
    const back = new AccountStore({ dir, scryptCost: { n: 1024, r: 8, p: 1 }, now: () => clock.t });
    assert.ok(await back.login('kid', 'kid-password-1'), 'the password still works');
    assert.equal(back.usedSeconds('kid'), 600);
    assert.throws(() => AccountStore.restore(dir, copy.accounts), (e: AccountError) => e.code === 'exists');
    assert.equal(AccountStore.restore(dir, copy.accounts, { force: true }), 2);
    assert.throws(() => AccountStore.restore(path.join(tmp(), 'a'), { users: [] }), (e: AccountError) => e.code === 'unknown');
    assert.throws(() => AccountStore.restore(path.join(tmp(), 'a'), undefined), (e: AccountError) => e.code === 'unknown', 'a consoles-only copy has no accounts');
  });
});
