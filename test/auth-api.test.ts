// SPDX-License-Identifier: AGPL-3.0-only
//
// Logging in to a bridge: the /api/ side, the WebSocket, and minutes per day.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConsoleStore } from '../src/console/store.ts';
import { AccountStore } from '../src/bridge/accounts.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { FakeLink } from './support/fake-link.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const bridges: Bridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

interface Rig {
  bridge: Bridge;
  accounts: AccountStore;
  base: string;
  /** Call the API; `as` is a session value (sent as the cookie). */
  call(method: string, url: string, body?: unknown, o?: { as?: string; headers?: Record<string, string> }): Promise<{ status: number; data: any; cookie: string | null }>;
  /** Log in and give the session value. */
  session(name: string, password: string): Promise<string>;
}

async function rig(o: { token?: string; now?: () => number } = {}): Promise<Rig> {
  const dir = mkdtempSync(path.join(tmpdir(), 'gtp-auth-'));
  dirs.push(dir);
  const accounts = new AccountStore({ dir: path.join(dir, 'accounts'), scryptCost: { n: 1024, r: 8, p: 1 }, ...(o.now ? { now: o.now } : {}) });
  const owner = accounts.invite('owner', { role: 'owner' });
  await accounts.acceptInvite(owner.code, 'owner-password');
  const kid = accounts.invite('kid', { dailyMinutes: 1 });
  await accounts.acceptInvite(kid.code, 'kid-password-1');
  const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, accounts, ...(o.token ? { token: o.token } : {}), store: new ConsoleStore(path.join(dir, 'consoles.json')), createLink: () => new FakeLink() });
  bridges.push(bridge);
  const base = `http://127.0.0.1:${bridge.port}`;
  const call: Rig['call'] = async (method, url, body, opt = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opt.as ? { Cookie: `gtp_session=${opt.as}` } : {}), ...opt.headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie') };
  };
  const session = async (name: string, password: string): Promise<string> => {
    const r = await call('POST', '/api/login', { name, password });
    assert.equal(r.status, 200);
    return /gtp_session=([^;]+)/.exec(r.cookie ?? '')![1]!;
  };
  return { bridge, accounts, base, call, session };
}

describe('logging in over the API', () => {
  it('asks for a login before anything else, and says so in the answer', async () => {
    const r = await rig();
    const me = await r.call('GET', '/api/me');
    assert.equal(me.status, 401);
    assert.equal(me.data.login, true);
    assert.equal((await r.call('GET', '/api/consoles')).status, 401);
    assert.equal((await r.call('GET', '/api/discover')).status, 401);
    assert.equal((await r.call('GET', '/api/consoles', undefined, { as: 'forged' })).status, 401);
  });

  it('logs in, sets a cookie a script cannot read, and then answers', async () => {
    const r = await rig();
    const login = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' });
    assert.equal(login.status, 200);
    assert.match(login.cookie!, /^gtp_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/, 'not Secure on plain http');
    const sess = /gtp_session=([^;]+)/.exec(login.cookie!)![1]!;
    const me = await r.call('GET', '/api/me', undefined, { as: sess });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.name, 'kid');
    assert.equal(me.data.remainingSeconds, 60);
    assert.equal((await r.call('GET', '/api/consoles', undefined, { as: sess })).status, 200);
    const out = await r.call('POST', '/api/logout', {}, { as: sess });
    assert.match(out.cookie!, /Max-Age=0/);
    assert.equal((await r.call('GET', '/api/consoles', undefined, { as: sess })).status, 401, 'the session is over');
  });

  it('marks the cookie Secure when a proxy on this computer says the page came over HTTPS', async () => {
    const r = await rig();
    const login = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' }, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.match(login.cookie!, /; Secure$/);
  });

  it('slows down wrong guesses per name and per address, and a right login after the wait still works', async () => {
    const r = await rig();
    for (let i = 0; i < 6; i++) assert.equal((await r.call('POST', '/api/login', { name: 'kid', password: `wrong-guess-${i}` })).status, 401);
    const held = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' });
    assert.equal(held.status, 429, 'even the right password waits');
    assert.ok(held.data.retryAfterSeconds >= 1);
    // The address is held up as well, whatever name is tried.
    assert.equal((await r.call('POST', '/api/login', { name: 'someone', password: 'whatever-it-is' })).status, 429);
    // Behind a proxy the address is the one the proxy reports, so one visitor does not hold everybody up.
    const other = await r.call('POST', '/api/login', { name: 'owner', password: 'owner-password' }, { headers: { 'X-Real-IP': '203.0.113.9' } });
    assert.equal(other.status, 200);
  });

  it('refuses a cross-site page and a form post', async () => {
    const r = await rig();
    assert.equal((await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' }, { headers: { Origin: 'https://evil.example' } })).status, 403);
    const form = await fetch(`${r.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=kid&password=kid-password-1' });
    assert.equal(form.status, 415);
  });
});

describe('who may do what', () => {
  it('lets only the owner register or forget consoles, set tuning and manage people', async () => {
    const r = await rig();
    const owner = await r.session('owner', 'owner-password');
    const kid = await r.session('kid', 'kid-password-1');
    for (const [method, url, body] of [['POST', '/api/register', { host: '192.0.2.1', pin: '12345678' }], ['DELETE', '/api/consoles/aabbccddeeff', undefined], ['POST', '/api/stream/tuning', {}], ['POST', '/api/session-check', { mac: 'aabbccddeeff' }], ['GET', '/api/users', undefined], ['POST', '/api/users/invite', { name: 'x' }]] as const) {
      const denied = await r.call(method, url, body, { as: kid });
      assert.equal(denied.status, 403, `${method} ${url} is not for members`);
      assert.notEqual((await r.call(method, url, body, { as: owner })).status, 403, `${method} ${url} is for the owner`);
    }
    // What a member does need stays open to them.
    assert.equal((await r.call('GET', '/api/consoles', undefined, { as: kid })).status, 200);
    assert.equal((await r.call('GET', '/api/handover', undefined, { as: kid })).status, 200);
  });

  it('lets the owner invite, change minutes, switch off and remove people', async () => {
    const r = await rig();
    const owner = await r.session('owner', 'owner-password');
    const invited = await r.call('POST', '/api/users/invite', { name: 'guest', minutes: 45 }, { as: owner });
    assert.equal(invited.status, 200);
    assert.equal(invited.data.user.dailyMinutes, 45);
    const code: string = invited.data.code;
    assert.equal((await r.call('POST', '/api/invite-info', { code })).data.name, 'guest');
    const bad = await r.call('POST', '/api/accept-invite', { code, password: 'short' });
    assert.equal(bad.status, 400);
    const accepted = await r.call('POST', '/api/accept-invite', { code, password: 'guest-password' });
    assert.equal(accepted.status, 200);
    assert.match(accepted.cookie!, /gtp_session=/, 'accepting the invitation logs in');
    assert.equal((await r.call('POST', '/api/accept-invite', { code, password: 'guest-password' })).status, 404, 'a code works once');
    assert.equal((await r.call('POST', '/api/users/minutes', { name: 'guest', minutes: null }, { as: owner })).data.user.dailyMinutes, null);
    assert.equal((await r.call('POST', '/api/users/minutes', { name: 'guest', minutes: 9999 }, { as: owner })).status, 400);
    assert.equal((await r.call('POST', '/api/users/disable', { name: 'guest', disabled: true }, { as: owner })).data.user.disabled, true);
    assert.equal((await r.call('POST', '/api/login', { name: 'guest', password: 'guest-password' })).status, 401);
    assert.equal((await r.call('POST', '/api/users/disable', { name: 'owner', disabled: true }, { as: owner })).status, 400, 'not oneself');
    assert.equal((await r.call('POST', '/api/users/remove', { name: 'guest' }, { as: owner })).status, 200);
    const list = await r.call('GET', '/api/users', undefined, { as: owner });
    assert.deepEqual(list.data.users.map((u: { name: string }) => u.name).sort(), ['kid', 'owner']);
    assert.ok(!JSON.stringify(list.data).includes('scrypt'), 'no hash is ever sent');
  });

  it('gives the owner the minutes each person played on each of the last 7 days', async () => {
    const r = await rig();
    const owner = await r.session('owner', 'owner-password');
    r.accounts.addUsage('kid', 90);
    const list = await r.call('GET', '/api/users', undefined, { as: owner });
    assert.equal(list.data.week.days.length, 7);
    assert.equal(list.data.week.days[6], r.accounts.dayOf(), 'today last');
    assert.deepEqual(list.data.week.people.find((p: { name: string }) => p.name === 'kid').seconds, [0, 0, 0, 0, 0, 0, 90]);
  });

  it('gives the owner, and nobody else, extra minutes today, hours, weekend minutes and the list of requests', async () => {
    const r = await rig(); // kid: 1 minute a day
    const owner = await r.session('owner', 'owner-password');
    const kid = await r.session('kid', 'kid-password-1');
    r.accounts.addUsage('kid', 60);
    const writes = [
      ['/api/users/extra', { name: 'kid', minutes: 30 }],
      ['/api/users/hours', { name: 'kid', from: '00:00', to: '23:59' }],
      ['/api/users/weekend', { name: 'kid', minutes: 30 }],
      ['/api/users/dismiss', { name: 'kid' }],
    ] as const;
    for (const [url, body] of writes) {
      assert.equal((await r.call('POST', url, body, { as: kid })).status, 403, `${url}: a member cannot give themselves time`);
      assert.equal((await r.call('POST', url, body)).status, 401, `${url}: nor can somebody not logged in`);
    }
    assert.equal(r.accounts.remainingSeconds('kid'), 0, 'nothing was granted by those');
    // Asking is all a member can do, and it grants nothing.
    const asked = await r.call('POST', '/api/me/ask-time', { minutes: 30 }, { as: kid });
    assert.equal(asked.status, 200);
    assert.equal((await r.call('POST', '/api/me/ask-time', { minutes: 30 }, { as: kid })).status, 429, 'once, not over and over');
    assert.equal((await r.call('POST', '/api/me/ask-time', { minutes: 30 })).status, 401);
    assert.equal(r.accounts.remainingSeconds('kid'), 0);
    assert.equal((await r.call('POST', '/api/me/ask-time', { minutes: 15 }, { as: owner })).status, 400, 'the owner has no limit to ask about');
    const list = await r.call('GET', '/api/users', undefined, { as: owner });
    assert.deepEqual(list.data.requests.map((q: { name: string; minutes: number }) => [q.name, q.minutes]), [['kid', 30]]);
    // The owner answers with +30.
    const granted = await r.call('POST', '/api/users/extra', { name: 'kid', minutes: 30 }, { as: owner });
    assert.equal(granted.status, 200);
    assert.equal(granted.data.remainingSeconds, 30 * 60);
    assert.equal(granted.data.user.request, null);
    assert.equal((await r.call('GET', '/api/me', undefined, { as: kid })).data.remainingSeconds, 30 * 60, 'the member sees it');
    assert.equal((await r.call('POST', '/api/users/extra', { name: 'kid', minutes: 999 }, { as: owner })).status, 400);
    const hours = await r.call('POST', '/api/users/hours', { name: 'kid', from: '16:00', to: '21:00' }, { as: owner });
    assert.deepEqual(hours.data.user.hours, { from: '16:00', to: '21:00' });
    assert.equal((await r.call('POST', '/api/users/hours', { name: 'kid', from: 'soon', to: '21:00' }, { as: owner })).status, 400);
    assert.equal((await r.call('POST', '/api/users/hours', { name: 'kid', hours: null }, { as: owner })).data.user.hours, null);
    assert.equal((await r.call('POST', '/api/users/weekend', { name: 'kid', minutes: 45 }, { as: owner })).data.user.weekendMinutes, 45);
  });

  it('keeps the token for tools: it works as the owner, but only where one is set', async () => {
    const r = await rig({ token: 'tool-token' });
    assert.equal((await r.call('GET', '/api/consoles', undefined, { headers: { Authorization: 'Bearer tool-token' } })).status, 200);
    assert.equal((await r.call('GET', '/api/consoles', undefined, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await r.call('DELETE', '/api/consoles/aabbccddeeff', undefined, { headers: { Authorization: 'Bearer tool-token' } })).status, 404);
  });

  it('is not there at all on a bridge without accounts', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gtp-auth-'));
    dirs.push(dir);
    const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, store: new ConsoleStore(path.join(dir, 'c.json')), createLink: () => new FakeLink() });
    bridges.push(bridge);
    const me = await fetch(`http://127.0.0.1:${bridge.port}/api/me`);
    assert.deepEqual(await me.json(), { accounts: false });
    assert.equal((await fetch(`http://127.0.0.1:${bridge.port}/api/consoles`)).status, 200);
  });
});

/** A WebSocket client for these tests; `cookie` is the session value. */
function open(port: number, cookie?: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; messages: any[]; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, cookie ? ({ headers: { Cookie: `gtp_session=${cookie}`, ...headers } } as never) : undefined);
    const messages: any[] = [];
    const closed = new Promise<number>((res) => (ws.onclose = (e) => res(e.code)));
    ws.onmessage = (e) => typeof e.data === 'string' && messages.push(JSON.parse(e.data));
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', client: 'test' }));
      resolve({ ws, messages, closed });
    };
    ws.onerror = () => reject(new Error('websocket error'));
  });
}
const until = async (f: () => boolean, ms = 6000): Promise<void> => {
  const end = Date.now() + ms;
  while (!f()) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('playing with a login', () => {
  it('refuses a page that is not logged in', async () => {
    const r = await rig();
    const c = await open(r.bridge.port);
    assert.equal(await c.closed, 4401);
    assert.equal(c.messages[0].code, 'unauthorized');
  });

  it('lets the owner play with no limit (the time is still written down, it just never ends the stream)', async () => {
    const r = await rig();
    const owner = await r.session('owner', 'owner-password');
    const c = await open(r.bridge.port, owner);
    await until(() => c.messages.some((m) => m.type === 'ready'));
    await until(() => c.messages.some((m) => m.type === 'quota'));
    assert.equal(c.messages.find((m) => m.type === 'quota').remainingSeconds, null);
    c.ws.close();
    await c.closed;
    assert.ok(r.accounts.usedSeconds('owner') <= 2);
    assert.equal(r.accounts.remainingSeconds('owner'), null);
  });

  it('counts a member\'s seconds, tells the page how many are left, and ends the stream when they run out', async () => {
    const r = await rig(); // kid: 1 minute a day
    r.accounts.addUsage('kid', 57); // 3 seconds left
    const kid = await r.session('kid', 'kid-password-1');
    const c = await open(r.bridge.port, kid);
    await until(() => c.messages.some((m) => m.type === 'ready'));
    await until(() => c.messages.some((m) => m.type === 'quota'));
    assert.ok(c.messages.find((m) => m.type === 'quota').remainingSeconds <= 3);
    assert.equal(await c.closed, 4403, 'ended by the bridge when the minutes are up');
    assert.ok(c.messages.some((m) => m.code === 'quota-ended'));
    assert.ok(r.accounts.usedSeconds('kid') >= 59, `used ${r.accounts.usedSeconds('kid')}`);
    assert.equal(r.accounts.remainingSeconds('kid'), 0);
  });

  it('does not even start the console when no time is left', async () => {
    const r = await rig();
    r.accounts.addUsage('kid', 60);
    const kid = await r.session('kid', 'kid-password-1');
    const c = await open(r.bridge.port, kid);
    assert.equal(await c.closed, 4403);
    assert.ok(c.messages.some((m) => m.code === 'quota-exhausted'));
    assert.ok(!c.messages.some((m) => m.type === 'ready'));
  });

  it('tells somebody who finds the console taken who is playing, since when, and how long they have left', async () => {
    const r = await rig(); // kid: 1 minute a day
    const kid = await r.session('kid', 'kid-password-1');
    const owner = await r.session('owner', 'owner-password');
    const before = Date.now();
    const playing = await open(r.bridge.port, kid);
    await until(() => playing.messages.some((m) => m.type === 'ready'));
    const other = await open(r.bridge.port, owner);
    assert.equal(await other.closed, 4409);
    const busy = other.messages.find((m) => m.code === 'busy');
    assert.equal(busy.holder.name, 'kid');
    assert.ok(busy.holder.since >= before && busy.holder.since <= Date.now());
    assert.ok(busy.holder.remainingSeconds > 0 && busy.holder.remainingSeconds <= 60, String(busy.holder.remainingSeconds));
    playing.ws.close();
    await playing.closed;
  });

  it('does not start the console for a member outside the hours the owner chose, and says when they may play', async () => {
    const r = await rig();
    const now = r.accounts.clock();
    const inAnHour = r.accounts.clock(Date.now() + 3600_000);
    const inTwo = r.accounts.clock(Date.now() + 2 * 3600_000);
    r.accounts.setHours('kid', { from: inAnHour, to: inTwo });
    const kid = await r.session('kid', 'kid-password-1');
    const c = await open(r.bridge.port, kid);
    assert.equal(await c.closed, 4403);
    const refused = c.messages.find((m) => m.code === 'outside-hours');
    assert.equal(refused.message, `You can play between ${inAnHour} and ${inTwo}.`);
    assert.ok(!c.messages.some((m) => m.type === 'ready'));
    // Inside the hours it plays, and the owner is never held to any.
    r.accounts.setHours('kid', { from: now, to: inAnHour });
    const ok = await open(r.bridge.port, kid);
    await until(() => ok.messages.some((m) => m.type === 'ready'));
    ok.ws.close();
    await ok.closed;
  });

  it('ends a member\'s game at bedtime when the owner chose that the end of the hours ends it, and says why', async () => {
    // The family's clock is put 3 seconds before a full minute, so that hours ending at that minute end 3 seconds into the game.
    const offset = (57_000 - (Date.now() % 60_000) + 60_000) % 60_000;
    const r = await rig({ now: () => Date.now() + offset }); // kid: 1 minute a day, so the minutes are not what ends it
    const now = Date.now() + offset;
    const owner = await r.session('owner', 'owner-password');
    const set = await r.call('POST', '/api/users/hours', { name: 'kid', from: r.accounts.clock(now - 3600_000), to: r.accounts.clock(now + 10_000), bedtime: true }, { as: owner });
    assert.equal(set.status, 200);
    assert.equal(set.data.user.bedtime, true);
    const kid = await r.session('kid', 'kid-password-1');
    const me = await r.call('GET', '/api/me', undefined, { as: kid });
    assert.ok(me.data.remainingSeconds <= 3, `the member sees the time until bedtime: ${me.data.remainingSeconds}`);
    const c = await open(r.bridge.port, kid);
    await until(() => c.messages.some((m) => m.type === 'ready'));
    await until(() => c.messages.some((m) => m.type === 'quota'));
    const quota = c.messages.find((m) => m.type === 'quota');
    assert.ok(quota.remainingSeconds <= 3 && quota.bedtime === true, JSON.stringify(quota));
    assert.equal(await c.closed, 4403, 'ended by the bridge at bedtime');
    assert.equal(c.messages.find((m) => m.code === 'quota-ended')?.message, 'It is bedtime: the hours to play have ended for today');
    assert.ok(r.accounts.remainingSeconds('kid')! > 0, 'with minutes still left');
  });

  it('lets extra minutes from the owner start a member whose daily time is used up, and still ends the stream when they run out', async () => {
    const r = await rig(); // kid: 1 minute a day
    r.accounts.addUsage('kid', 60);
    const kid = await r.session('kid', 'kid-password-1');
    const refused = await open(r.bridge.port, kid);
    assert.equal(await refused.closed, 4403, 'the daily limit still applies');
    r.accounts.grantExtra('kid', 1);
    r.accounts.addUsage('kid', 57); // 3 seconds of the extra minute left
    const c = await open(r.bridge.port, kid);
    await until(() => c.messages.some((m) => m.type === 'ready'));
    assert.equal(await c.closed, 4403);
    assert.ok(c.messages.some((m) => m.code === 'quota-ended'));
  });

  it('keeps the seconds already played when the member leaves early', async () => {
    const r = await rig();
    const kid = await r.session('kid', 'kid-password-1');
    const c = await open(r.bridge.port, kid);
    await until(() => c.messages.some((m) => m.type === 'ready'));
    await new Promise((res) => setTimeout(res, 2300));
    c.ws.close();
    await c.closed;
    await until(() => r.accounts.usedSeconds('kid') >= 2);
    assert.ok(r.accounts.usedSeconds('kid') <= 4);
  });
});

describe('where an account is used (the owner\'s Logins and plays)', () => {
  const WIN_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';

  it('shows the owner each browser a member logged in on, with the address behind the proxy, and logs one out', async () => {
    const r = await rig();
    const atHome = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' }, { headers: { 'X-Real-IP': '192.168.1.20', 'User-Agent': IPHONE } });
    const away = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' }, { headers: { 'X-Real-IP': '203.0.113.7', 'User-Agent': WIN_CHROME } });
    const awaySession = /gtp_session=([^;]+)/.exec(away.cookie ?? '')![1]!;
    assert.ok(atHome.status === 200 && away.status === 200);
    const owner = await r.session('owner', 'owner-password');
    const a = await r.call('GET', '/api/users/activity?name=kid', undefined, { as: owner, headers: { 'X-Real-IP': '192.168.1.20' } });
    assert.equal(a.status, 200);
    assert.equal(a.data.here, '192.168.1.20', 'the owner\'s own address, to tell "here" from elsewhere');
    const byIp = Object.fromEntries(a.data.sessions.map((s: any) => [s.ip, s]));
    assert.equal(byIp['192.168.1.20'].device, 'Safari on iPhone');
    assert.equal(byIp['203.0.113.7'].device, 'Chrome on Windows');
    assert.ok(byIp['203.0.113.7'].createdAt > 0);
    assert.ok(!JSON.stringify(a.data).includes(awaySession), 'the session value itself is never shown');

    const kidAsks = await r.call('GET', '/api/users/activity?name=kid', undefined, { as: awaySession });
    assert.equal(kidAsks.status, 403, 'only the owner sees it');

    const ended = await r.call('POST', '/api/users/end-sessions', { name: 'kid', id: byIp['203.0.113.7'].id }, { as: owner });
    assert.equal(ended.data.ended, 1);
    assert.equal((await r.call('GET', '/api/me', undefined, { as: awaySession })).status, 401, 'that browser is logged out');
    const left = await r.call('GET', '/api/users/activity?name=kid', undefined, { as: owner });
    assert.deepEqual(left.data.sessions.map((s: any) => s.ip).sort(), ['192.168.1.20', 'unknown'], 'the other two (one made by the invitation in this rig, with no address)');
    assert.equal((await r.call('POST', '/api/users/end-sessions', { name: 'kid' }, { as: owner })).data.ended, 2, 'and everywhere');
  });

  it('keeps each game a member played with its length, browser and address', async () => {
    const r = await rig(); // kid: 1 minute a day
    r.accounts.addUsage('kid', 48); // 12 seconds left: a game long enough to be kept
    const kid = await r.call('POST', '/api/login', { name: 'kid', password: 'kid-password-1' }, { headers: { 'X-Real-IP': '198.51.100.4', 'User-Agent': WIN_CHROME } });
    const session = /gtp_session=([^;]+)/.exec(kid.cookie ?? '')![1]!;
    const c = await open(r.bridge.port, session, { 'X-Real-IP': '198.51.100.4', 'User-Agent': WIN_CHROME });
    assert.equal(await c.closed, 4403);
    const plays = r.accounts.playsOf('kid');
    assert.equal(plays.length, 1);
    assert.equal(plays[0]!.ip, '198.51.100.4');
    assert.equal(plays[0]!.device, 'Chrome on Windows');
    assert.ok(plays[0]!.seconds >= 10 && plays[0]!.seconds <= 13, `seconds ${plays[0]!.seconds}`);
  });
});
