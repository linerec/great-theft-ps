// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { AccountError, AccountStore, hashPassword, verifyPassword } from '../src/bridge/accounts.ts';
import { Throttle } from '../src/bridge/auth-api.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-accounts-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const HOUR = 3600_000;
const CHEAP = { n: 1024, r: 8, p: 1 }; // the real cost is for servers; tests should not spend the machine on it
const make = (dir = tmp(), clock = { t: Date.UTC(2026, 10, 24, 15, 0, 0) }): { s: AccountStore; clock: { t: number }; dir: string } => ({ s: new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP }), clock, dir });

async function setUp(s: AccountStore): Promise<void> {
  const owner = s.invite('owner', { role: 'owner' });
  await s.acceptInvite(owner.code, 'correct horse');
  const kid = s.invite('kid', { dailyMinutes: 90 });
  await s.acceptInvite(kid.code, 'kid-password-1');
}

describe('passwords', () => {
  it('are kept as salted hashes that only the right password opens', async () => {
    const h = await hashPassword('hunter22');
    assert.match(h, /^scrypt\$\d+\$\d+\$\d+\$/);
    assert.notEqual(h, await hashPassword('hunter22'), 'a new salt each time');
    assert.equal(await verifyPassword('hunter22', h), true);
    assert.equal(await verifyPassword('hunter23', h), false);
    assert.equal(await verifyPassword('hunter22', 'garbage'), false);
  });
});

describe('inviting and logging in', () => {
  it('sets a password through a one-time invitation, and the files never hold the password or the codes', async () => {
    const { s, dir } = make();
    assert.equal(s.empty, true);
    const inv = s.invite('Owner', { role: 'owner' });
    assert.equal(s.inviteFor(inv.code), 'Owner');
    assert.equal(s.inviteFor('wrong'), null);
    await assert.rejects(s.acceptInvite(inv.code, 'short'), (e: AccountError) => e.code === 'bad-password');
    const ok = await s.acceptInvite(inv.code, 'correct horse');
    assert.equal(ok.user.role, 'owner');
    assert.equal(s.inviteFor(inv.code), null, 'a code works once');
    await assert.rejects(s.acceptInvite(inv.code, 'another pass'), (e: AccountError) => e.code === 'bad-invite');
    for (const f of ['accounts.json', 'invites.json', 'sessions.json']) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      assert.ok(!text.includes('correct horse'), `${f} holds no password`);
      assert.ok(!text.includes(inv.code) && !text.includes(ok.session), `${f} holds no code or session value`);
      assert.equal(statSync(path.join(dir, f)).mode & 0o077, 0, `${f} is private`);
    }
  });

  it('logs in with the right password, and a wrong name looks the same as a wrong password', async () => {
    const { s } = make();
    await setUp(s);
    assert.ok(await s.login('KID', 'kid-password-1'), 'names are not case sensitive');
    assert.equal(await s.login('kid', 'nope-nope-1'), null);
    assert.equal(await s.login('nobody', 'kid-password-1'), null);
    assert.equal(await s.login('kid', ''), null);
  });

  it('keeps a session for 30 days from the last use, and ends it at logout, when switched off, or with a new password', async () => {
    const { s, clock } = make();
    await setUp(s);
    const a = (await s.login('kid', 'kid-password-1'))!;
    assert.equal(s.userFor(a.session)?.name, 'kid');
    assert.equal(s.userFor('forged'), null);
    clock.t += 29 * 24 * HOUR;
    assert.equal(s.userFor(a.session)?.name, 'kid', 'still good, and renewed by this use');
    clock.t += 29 * 24 * HOUR;
    assert.equal(s.userFor(a.session)?.name, 'kid', '29 days after the renewal');
    clock.t += 31 * 24 * HOUR;
    assert.equal(s.userFor(a.session), null, 'idle for 31 days: over');
    const b = (await s.login('kid', 'kid-password-1'))!;
    s.logout(b.session);
    assert.equal(s.userFor(b.session), null);
    const c = (await s.login('kid', 'kid-password-1'))!;
    s.setDisabled('kid', true);
    assert.equal(s.userFor(c.session), null);
    assert.equal(await s.login('kid', 'kid-password-1'), null, 'a switched-off person cannot log in');
    s.setDisabled('kid', false);
    const d = (await s.login('kid', 'kid-password-1'))!;
    const again = s.invite('kid');
    assert.equal(s.userFor(d.session), null, 'a new invitation ends the old sessions');
    assert.equal(await s.login('kid', 'kid-password-1'), null, 'and the old password until a new one is set');
    await s.acceptInvite(again.code, 'second-password');
    assert.ok(await s.login('kid', 'second-password'));
  });

  it('lets an invitation lapse after 48 hours', async () => {
    const { s, clock } = make();
    const inv = s.invite('owner', { role: 'owner' });
    clock.t += 47 * HOUR;
    assert.equal(s.inviteFor(inv.code), 'owner');
    clock.t += 2 * HOUR;
    assert.equal(s.inviteFor(inv.code), null);
  });

  it('refuses odd names and keeps the last owner', async () => {
    const { s } = make();
    for (const bad of ['', 'a b', 'x'.repeat(25), '../etc']) assert.throws(() => s.invite(bad), (e: AccountError) => e.code === 'bad-name');
    await setUp(s);
    assert.throws(() => s.remove('owner'), (e: AccountError) => e.code === 'last-owner');
    assert.throws(() => s.setDisabled('owner', true), (e: AccountError) => e.code === 'last-owner');
    s.remove('kid');
    assert.equal(s.get('kid'), null);
  });

  it('keeps everything across a restart', async () => {
    const { s, dir, clock } = make();
    await setUp(s);
    const a = (await s.login('kid', 'kid-password-1'))!;
    s.addUsage('kid', 600);
    const again = new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP });
    assert.equal(again.userFor(a.session)?.name, 'kid');
    assert.equal(again.usedSeconds('kid'), 600);
    assert.ok(await again.login('owner', 'correct horse'));
  });
});

describe('minutes per day', () => {
  it('counts played seconds against the day, and the owner has no limit', async () => {
    const { s } = make();
    await setUp(s);
    assert.equal(s.remainingSeconds('kid'), 90 * 60);
    s.addUsage('kid', 1000);
    s.addUsage('kid', 800);
    assert.equal(s.usedSeconds('kid'), 1800);
    assert.equal(s.remainingSeconds('kid'), 90 * 60 - 1800);
    assert.equal(s.remainingSeconds('owner'), null);
    s.addUsage('owner', 99999);
    assert.equal(s.remainingSeconds('owner'), null);
    s.addUsage('kid', 99999);
    assert.equal(s.remainingSeconds('kid'), 0, 'never below zero');
    assert.equal(s.setMinutes('kid', null).dailyMinutes, null);
    assert.equal(s.remainingSeconds('kid'), null);
    assert.equal(s.setMinutes('owner', 10).dailyMinutes, null, 'the owner stays unlimited');
    assert.throws(() => s.setMinutes('kid', -5), (e: AccountError) => e.code === 'bad-minutes');
    assert.throws(() => s.setMinutes('kid', 1.5), (e: AccountError) => e.code === 'bad-minutes');
  });

  it('starts a new day at midnight in the family time zone, not at midnight UTC', async () => {
    const { s, clock } = make(tmp(), { t: Date.UTC(2026, 10, 24, 20, 0, 0) }); // 15:00 in New York
    await setUp(s);
    s.addUsage('kid', 3000);
    clock.t = Date.UTC(2026, 10, 25, 3, 0, 0); // 22:00 in New York: still the 24th, though UTC has turned
    assert.equal(s.dayOf(), '2026-11-24');
    assert.equal(s.usedSeconds('kid'), 3000);
    clock.t = Date.UTC(2026, 10, 25, 5, 30, 0); // 00:30 on the 25th in New York
    assert.equal(s.dayOf(), '2026-11-25');
    assert.equal(s.usedSeconds('kid'), 0, 'a fresh day');
    assert.equal(s.remainingSeconds('kid'), 90 * 60);
    clock.t = Date.UTC(2026, 10, 25, 4, 59, 59);
    assert.equal(s.dayOf(), '2026-11-24', 'daylight saving is not in play in November: the day ends at 05:00 UTC');
  });

  it('can be set to another time zone', () => {
    const s = new AccountStore({ dir: tmp(), scryptCost: CHEAP, timeZone: 'Asia/Seoul', now: () => Date.UTC(2026, 10, 24, 16, 0, 0) });
    assert.equal(s.dayOf(), '2026-11-25');
  });
});

describe('the owner\'s finer controls for a family', () => {
  it('adds extra minutes for today only: they count now and are gone after midnight in the family time zone', async () => {
    const { s, clock } = make(); // Tuesday 10:00 in New York
    await setUp(s); // kid: 90 min a day
    s.addUsage('kid', 90 * 60);
    assert.equal(s.remainingSeconds('kid'), 0);
    s.grantExtra('kid', 15);
    assert.equal(s.remainingSeconds('kid'), 15 * 60);
    assert.equal(s.grantExtra('kid', 30).extraMinutesToday, 45);
    assert.equal(s.remainingSeconds('kid'), 45 * 60);
    clock.t = Date.UTC(2026, 10, 25, 5, 0, 0); // midnight in New York
    assert.equal(s.extraMinutes('kid'), 0, 'yesterday\'s extra is gone');
    assert.equal(s.remainingSeconds('kid'), 90 * 60, 'and the daily limit is what it was');
  });

  it('refuses extra time that is not a whole number, too much in one day, or for someone without a limit', async () => {
    const { s } = make();
    await setUp(s);
    assert.throws(() => s.grantExtra('kid', 0), (e: AccountError) => e.code === 'bad-minutes');
    assert.throws(() => s.grantExtra('kid', 2.5), (e: AccountError) => e.code === 'bad-minutes');
    s.grantExtra('kid', 240);
    assert.throws(() => s.grantExtra('kid', 1), (e: AccountError) => e.code === 'bad-minutes');
    assert.throws(() => s.grantExtra('owner', 15), (e: AccountError) => e.code === 'no-limit');
    assert.throws(() => s.grantExtra('nobody', 15), (e: AccountError) => e.code === 'unknown');
  });

  it('uses the weekend minutes on Saturday and Sunday, and the daily ones otherwise', async () => {
    const { s, clock } = make();
    await setUp(s);
    s.setWeekendMinutes('kid', 180);
    assert.equal(s.isWeekend(), false);
    assert.equal(s.remainingSeconds('kid'), 90 * 60);
    clock.t = Date.UTC(2026, 10, 28, 15, 0, 0); // Saturday
    assert.equal(s.isWeekend(), true);
    assert.equal(s.remainingSeconds('kid'), 180 * 60);
    s.setWeekendMinutes('kid', null);
    assert.equal(s.remainingSeconds('kid'), 90 * 60, 'none set: the same as other days');
    assert.throws(() => s.setWeekendMinutes('kid', 5000), (e: AccountError) => e.code === 'bad-minutes');
  });

  it('lets a member start only inside their hours, also across midnight, and the owner always', async () => {
    const { s, clock } = make(); // 10:00 in New York
    await setUp(s);
    assert.deepEqual(s.allowedNow('kid'), { ok: true }, 'no hours: any time');
    s.setHours('kid', { from: '16:00', to: '21:00' });
    assert.deepEqual(s.allowedNow('kid'), { ok: false, from: '16:00', to: '21:00' });
    clock.t = Date.UTC(2026, 10, 24, 21, 0, 0); // 16:00
    assert.deepEqual(s.allowedNow('kid'), { ok: true });
    clock.t = Date.UTC(2026, 10, 25, 2, 0, 0); // 21:00: the end is not inside
    assert.equal(s.allowedNow('kid').ok, false);
    s.setHours('kid', { from: '20:00', to: '01:00' });
    assert.equal(s.allowedNow('kid').ok, true, '21:00 is inside 20:00 to 01:00');
    clock.t = Date.UTC(2026, 10, 25, 7, 0, 0); // 02:00
    assert.equal(s.allowedNow('kid').ok, false);
    assert.deepEqual(s.allowedNow('owner'), { ok: true });
    assert.throws(() => s.setHours('kid', { from: '25:00', to: '01:00' }), (e: AccountError) => e.code === 'bad-hours');
    assert.throws(() => s.setHours('kid', { from: '10:00', to: '10:00' }), (e: AccountError) => e.code === 'bad-hours');
    s.setHours('kid', null);
    assert.equal(s.allowedNow('kid').ok, true);
  });

  it('counts down to a member\'s bedtime only when the owner chose that the hours end a running game', async () => {
    const { s, clock } = make(); // 10:00 in New York
    await setUp(s); // kid: 90 min a day
    s.setHours('kid', { from: '09:00', to: '10:30' });
    assert.equal(s.get('kid')!.bedtime, false, 'off unless turned on');
    assert.equal(s.untilBedtime('kid'), null, 'off: the hours only say when a game may start');
    assert.equal(s.secondsLeft('kid'), 90 * 60);
    s.setHours('kid', { from: '09:00', to: '10:30' }, true);
    assert.equal(s.get('kid')!.bedtime, true);
    assert.equal(s.untilBedtime('kid'), 30 * 60);
    assert.equal(s.secondsLeft('kid'), 30 * 60, 'the smaller of the minutes left and the time until bedtime');
    s.addUsage('kid', 80 * 60);
    assert.equal(s.secondsLeft('kid'), 10 * 60, 'the minutes, when they run out first');
    clock.t += 29 * 60_000 + 15_000; // 10:29:15
    assert.equal(s.untilBedtime('kid'), 45);
    clock.t += 45_000; // 10:30: the end of the hours
    assert.equal(s.untilBedtime('kid'), 0);
    assert.equal(s.secondsLeft('kid'), 0);
    s.setHours('kid', { from: '20:00', to: '01:00' });
    assert.equal(s.get('kid')!.bedtime, true, 'new hours keep the choice when it is not given');
    clock.t = Date.UTC(2026, 10, 25, 3, 0, 0); // 22:00: three hours to bedtime, across midnight
    assert.equal(s.untilBedtime('kid'), 3 * 3600);
    s.setHours('kid', null);
    assert.equal(s.untilBedtime('kid'), null, 'no hours: no bedtime');
    s.setHours('owner', { from: '09:00', to: '10:30' }, true);
    assert.equal(s.untilBedtime('owner'), null, 'never the owner');
    assert.equal(s.get('owner')!.bedtime, false);
  });

  it('gives the seconds played on each of the last 7 days for the owner\'s week view, today last', async () => {
    const { s, clock, dir } = make(); // Tuesday 24 November, 10:00 in New York
    await setUp(s);
    assert.deepEqual(s.lastDays('kid').map((d) => d.seconds), [0, 0, 0, 0, 0, 0, 0], 'nothing played yet');
    s.addUsage('kid', 600);
    clock.t -= 24 * HOUR;
    s.addUsage('kid', 1200);
    clock.t -= 6 * 24 * HOUR; // eight days back from the first: not in the week
    s.addUsage('kid', 999);
    clock.t += 7 * 24 * HOUR;
    const week = s.lastDays('kid');
    assert.deepEqual(week.map((d) => d.day), ['2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24']);
    assert.deepEqual(week.map((d) => d.seconds), [0, 0, 0, 0, 0, 1200, 600]);
    assert.deepEqual(new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP }).lastDays('kid').map((d) => d.seconds), [0, 0, 0, 0, 0, 1200, 600], 'kept across a restart');
    // A day of 23 hours (summer time began on 14 March 2027 in New York) is neither skipped nor counted twice.
    clock.t = Date.UTC(2027, 2, 15, 4, 30); // 00:30 on the 15th
    assert.deepEqual(s.recentDays(3), ['2027-03-13', '2027-03-14', '2027-03-15']);
  });

  it('keeps a member\'s request for more time without giving any, until the owner grants or dismisses it', async () => {
    const { s, clock } = make();
    await setUp(s);
    s.addUsage('kid', 90 * 60);
    s.askForTime('kid', 30);
    assert.equal(s.remainingSeconds('kid'), 0, 'asking gives nothing');
    assert.deepEqual(s.requests().map((r) => [r.name, r.minutes]), [['kid', 30]]);
    assert.deepEqual(s.get('kid')!.request, { at: clock.t, minutes: 30 });
    assert.throws(() => s.askForTime('kid', 15), (e: AccountError) => e.code === 'too-soon');
    assert.throws(() => s.askForTime('kid', 999), (e: AccountError) => e.code === 'bad-minutes');
    assert.throws(() => s.askForTime('owner', 15), (e: AccountError) => e.code === 'no-limit');
    s.dismissRequest('kid');
    assert.deepEqual(s.requests(), []);
    clock.t += 3 * 60_000;
    s.askForTime('kid', 15);
    s.grantExtra('kid', 15);
    assert.deepEqual(s.requests(), [], 'granting answers the request');
    assert.equal(s.remainingSeconds('kid'), 15 * 60);
  });

  it('keeps all of it across a restart, and a name like __proto__ is only a name', async () => {
    const { s, clock, dir } = make();
    await setUp(s);
    s.setHours('kid', { from: '16:00', to: '21:00' }, true);
    s.setWeekendMinutes('kid', 120);
    s.grantExtra('kid', 15);
    s.askForTime('kid', 30);
    await s.acceptInvite(s.invite('__proto__', { dailyMinutes: 10 }).code, 'proto-password');
    s.grantExtra('__proto__', 5);
    const again = new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP });
    const kid = again.get('kid')!;
    assert.deepEqual(kid.hours, { from: '16:00', to: '21:00' });
    assert.equal(kid.bedtime, true);
    assert.equal(kid.weekendMinutes, 120);
    assert.equal(kid.extraMinutesToday, 15);
    assert.equal(kid.request?.minutes, 30);
    assert.equal(again.extraMinutes('__proto__'), 5);
    assert.equal(again.remainingSeconds('__proto__'), 15 * 60);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('reads a file written before these controls existed as "the same every day, at any time", and writes it in the new shape', () => {
    const dir = tmp();
    const old = [{ name: 'kid', role: 'member', dailyMinutes: 60, password: null, disabled: false, createdAt: '2026-11-01T00:00:00.000Z' }];
    writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(old));
    const s = new AccountStore({ dir, scryptCost: CHEAP, now: () => Date.UTC(2026, 10, 28, 15, 0, 0) }); // a Saturday
    const kid = s.get('kid')!;
    assert.equal(kid.weekendMinutes, null);
    assert.equal(kid.hours, null);
    assert.equal(kid.bedtime, false, 'a running game is not ended, as before');
    assert.equal(kid.extraMinutesToday, 0);
    assert.equal(s.remainingSeconds('kid'), 60 * 60, 'the daily limit still applies, weekend or not');
    assert.deepEqual(s.allowedNow('kid'), { ok: true });
    const written = JSON.parse(readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
    assert.equal(written[0].weekendMinutes, null);
    assert.equal(written[0].hours, null);
    assert.equal(written[0].bedtime, false);
  });
});

describe('slowing down guessing', () => {
  it('lets a few wrong tries through, then makes the wait grow, and forgives a success', () => {
    let now = 0;
    const t = new Throttle(() => now);
    for (let i = 0; i < 5; i++) {
      assert.equal(t.wait('a'), 0);
      t.fail('a');
    }
    assert.equal(t.wait('a'), 0, 'five failures are free');
    t.fail('a');
    assert.equal(t.wait('a'), 15_000);
    now += 15_000;
    assert.equal(t.wait('a'), 0);
    t.fail('a');
    assert.equal(t.wait('a'), 30_000);
    assert.equal(t.wait('b'), 0, 'others are not held up');
    t.ok('a');
    assert.equal(t.wait('a'), 0);
  });
});

describe('where an account is used', () => {
  it('keeps when and from where a login was made and last used, renewing "last used" only now and then', async () => {
    const { s, clock, dir } = make();
    await setUp(s);
    const ok = await s.login('kid', 'kid-password-1', { ip: '::ffff:192.168.1.20', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Safari/604.1' });
    const [v] = s.sessionsOf('kid').filter((x) => x.ip === '192.168.1.20');
    assert.ok(v && v.device === 'Safari on iPhone' && v.createdAt === clock.t && v.lastSeenAt === clock.t);
    clock.t += 60_000;
    s.userFor(ok!.session, { ip: '192.168.1.20', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Safari/604.1' });
    assert.equal(s.sessionsOf('kid').find((x) => x.id === v.id)!.lastSeenAt, clock.t - 60_000, 'a minute later from the same place: not rewritten');
    s.userFor(ok!.session, { ip: '203.0.113.9', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) Safari/604.1' });
    const moved = s.sessionsOf('kid').find((x) => x.id === v.id)!;
    assert.deepEqual([moved.ip, moved.lastIp, moved.lastSeenAt], ['192.168.1.20', '203.0.113.9', clock.t], 'another address: noted at once');
    const again = new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP });
    assert.equal(again.sessionsOf('kid').find((x) => x.id === v.id)!.lastIp, '203.0.113.9', 'kept over a restart');
  });

  it('reads sessions from before as unknown, and logs out one or all', async () => {
    const { s, dir, clock } = make();
    await setUp(s);
    const file = path.join(dir, 'sessions.json');
    const old = JSON.parse(readFileSync(file, 'utf8'));
    old.push({ hash: 'ab'.repeat(32), name: 'kid', expiresAt: clock.t + HOUR });
    writeFileSync(file, JSON.stringify(old));
    const s2 = new AccountStore({ dir, now: () => clock.t, scryptCost: CHEAP });
    const views = s2.sessionsOf('kid');
    assert.equal(views.length, 2, 'the invitation\'s login and the old one');
    const legacy = views.find((x) => x.id === 'ab'.repeat(8))!;
    assert.deepEqual([legacy.createdAt, legacy.device, legacy.ip], [null, null, null]);
    assert.equal(s2.endSessions('kid', legacy.id), 1);
    assert.equal(s2.endSessions('kid'), 1);
    assert.deepEqual(s2.sessionsOf('kid'), []);
    assert.throws(() => s2.sessionsOf('nobody'), AccountError);
  });

  it('keeps games of 10 s and more for 40 days, newest first, and forgets them with the person', async () => {
    const { s, clock } = make();
    await setUp(s);
    s.recordPlay('kid', clock.t - 5000, 5, { ip: '203.0.113.1' });
    assert.equal(s.playsOf('kid').length, 0, 'too short to keep');
    s.recordPlay('kid', clock.t - 600_000, 600, { ip: '203.0.113.1', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36' });
    clock.t += HOUR;
    s.recordPlay('kid', clock.t - 60_000, 60, { ip: '192.168.1.20' });
    assert.deepEqual(s.playsOf('kid').map((p) => [p.ip, p.seconds, p.device]), [['192.168.1.20', 60, 'unknown'], ['203.0.113.1', 600, 'Chrome on Windows']]);
    clock.t += 41 * 24 * HOUR;
    s.recordPlay('kid', clock.t - 30_000, 30, {});
    assert.deepEqual(s.playsOf('kid').map((p) => p.ip), ['unknown'], '40 days kept');
    s.remove('kid');
    assert.throws(() => s.playsOf('kid'), AccountError);
  });
});
