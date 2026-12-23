// SPDX-License-Identifier: AGPL-3.0-only
//
// The login window, the person's name and time left, in both languages. The module draws on the page the moment it is loaded, so
// each test gives it a page made of stand-ins (elements that remember what was written to them) and a bridge that answers what
// is asked. What matters here is what a person reads, and that it is read again in the new language when the language changes.

import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';

type Listener = (event: unknown) => void;
interface Page {
  els: Map<string, Record<string, any>>;
  /** What the page listens for, by event name (the document and the window together). */
  heard: Map<string, Listener[]>;
}

const globals = globalThis as unknown as Record<string, unknown>;
const had = new Map<string, unknown>();

const listen = (heard: Map<string, Listener[]>, type: string, f: Listener): void => void (heard.get(type) ?? heard.set(type, []).get(type)!).push(f);

/** An element that keeps what is written to it, and what it is listening for, and does nothing else. */
function element(): Record<string, any> {
  const heard = new Map<string, Listener[]>();
  const store: Record<string, any> = { open: false, hidden: false, textContent: '', className: '', value: '', dataset: {}, style: {}, heard };
  store.addEventListener = (type: string, f: Listener) => listen(heard, type, f);
  store.showModal = () => void (store.open = true);
  store.close = () => void (store.open = false);
  return new Proxy(store, { get: (o, k) => (k in o ? o[k as string] : () => undefined), set: (o, k, v) => ((o[k as string] = v), true) });
}

/** Loads the module on a page where the bridge answers `/api/me` with this, and the address bar says `hash`. */
async function open(tag: string, me: { status: number; data: unknown }, hash = '', routes: Record<string, { status: number; data: unknown }> = {}): Promise<Page> {
  const els = new Map<string, Record<string, any>>();
  const heard = new Map<string, Listener[]>();
  const stand: Record<string, unknown> = {
    // No box for the short messages at the bottom (ui.ts toast): they are not what is looked at here.
    document: { getElementById: (id: string) => (id === 'toasts' ? null : els.get(id) ?? els.set(id, element()).get(id)), addEventListener: (type: string, f: Listener) => listen(heard, type, f) },
    window: {
      fetch: async () => ({ status: me.status, json: async () => me.data }),
      addEventListener: (type: string, f: Listener) => listen(heard, type, f),
    },
    location: { hash, search: '', pathname: '/', origin: 'http://localhost' },
    // The calls the module makes itself: an invitation that is no longer good, and a server that is not there for anything else.
    fetch: async (url: string) => {
      if (url === '/api/invite-info') return { status: 404, json: async () => ({}) };
      const route = routes[url];
      if (route) return { status: route.status, json: async () => route.data };
      throw new TypeError('no server');
    },
    setInterval: () => 0,
  };
  for (const [name, value] of Object.entries(stand)) {
    if (!had.has(name)) had.set(name, globals[name]);
    globals[name] = value;
  }
  await import(`../web/account-ui.ts?${tag}`);
  await new Promise((resolve) => setTimeout(resolve, 5)); // the module asks who is logged in, and that answer comes back
  return { els, heard };
}

const say = (page: Page, event: string, detail: unknown): void => page.heard.get(event)!.forEach((f) => f({ detail, preventDefault() {} }));
const text = (page: Page, id: string): string => page.els.get(id)!.textContent;

afterEach(() => setLang('en'));
after(() => {
  for (const [name, value] of had) {
    if (value === undefined) delete globals[name];
    else globals[name] = value;
  }
});

describe('a person who is logged in', () => {
  let page: Page;
  before(async () => {
    page = await open('member', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false, active: true, usedSecondsToday: 0 }, remainingSeconds: null } });
  });

  it('sees their limit in the words of the page, and again in Korean when the language changes', () => {
    assert.equal(text(page, 'acctName'), 'Mia');
    assert.equal(text(page, 'acctRole'), '90 min per day');
    assert.equal(text(page, 'acctTime'), '90 min per day');
    setLang('ko');
    assert.equal(text(page, 'acctRole'), '하루 90분');
    assert.equal(text(page, 'acctTime'), '하루 90분');
    setLang('en');
    assert.equal(text(page, 'acctRole'), '90 min per day');
  });

  it('sees the time left, and it changes language with the page', () => {
    say(page, 'gtp:quota', { remainingSeconds: 290 });
    assert.equal(text(page, 'acctTime'), 'Time left 4:50');
    assert.equal(page.els.get('acctTime')!.className, 'chip wait');
    setLang('ko');
    assert.equal(text(page, 'acctTime'), '남은 시간 4:50');
    assert.equal(text(page, 'acctQuotaText'), '4:50');
  });
});

describe('a member\'s hours and asking for more time', () => {
  it('sees the hours the owner chose and a button to ask for more time, which says when it was asked', async () => {
    const page = await open('member-hours', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false, active: true, usedSecondsToday: 0, hours: { from: '16:00', to: '21:00' }, request: null }, remainingSeconds: 600 } });
    assert.equal(text(page, 'acctHours'), 'You can start playing 16:00 to 21:00');
    assert.equal(page.els.get('acctHours')!.hidden, false);
    assert.equal(page.els.get('acctAsk')!.hidden, false);
    assert.equal(text(page, 'acctAskText'), 'Ask for more time');
    setLang('ko');
    assert.equal(text(page, 'acctHours'), '16:00부터 21:00 사이에 플레이를 시작할 수 있습니다');
  });

  it('is told that the game ends at the end of the hours when the owner chose a bedtime', async () => {
    const page = await open('member-bedtime', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false, active: true, usedSecondsToday: 0, hours: { from: '16:00', to: '21:00' }, bedtime: true, request: null }, remainingSeconds: 600 } });
    assert.equal(text(page, 'acctHours'), 'You can play 16:00 to 21:00; the game ends at 21:00');
    setLang('ko');
    assert.equal(text(page, 'acctHours'), '16:00부터 21:00까지 플레이할 수 있습니다. 21:00에 게임이 끝납니다');
  });

  it('shows no such button to somebody without a limit, nor hours that were not set', async () => {
    const page = await open('member-free', { status: 200, data: { accounts: true, user: { name: 'Bo', role: 'member', dailyMinutes: null, disabled: false, active: true, usedSecondsToday: 0, hours: null }, remainingSeconds: null } });
    assert.equal(page.els.get('acctAsk')!.hidden, true);
    assert.equal(page.els.get('acctHours')!.hidden, true);
  });

  it('says it has asked already when a request is open', async () => {
    const page = await open('member-asked', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false, active: true, usedSecondsToday: 0, request: { at: 1, minutes: 15 } }, remainingSeconds: 0 } });
    assert.equal(text(page, 'acctAskText'), 'Asked for more time');
    assert.equal(page.els.get('acctAsk')!.disabled, true);
  });
});

describe('the time left where the header is not in sight', () => {
  it('is on the cover and over the picture; there, asking for more takes a second press', async () => {
    const asked: unknown[] = [];
    const page = await open('member-hud', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false, active: true, usedSecondsToday: 0, request: null }, remainingSeconds: 600 } });
    const answer = globals.fetch as (url: string) => Promise<unknown>;
    globals.fetch = async (url: string) => {
      if (url !== '/api/me/ask-time') return answer(url);
      asked.push(url);
      return { status: 200, json: async () => ({ request: { at: 1, minutes: 15 } }) };
    };
    const hud = page.els.get('hudTime')!;
    const press = (): void => (hud.heard as Map<string, Listener[]>).get('click')!.forEach((f) => f({}));
    assert.equal(text(page, 'factTimeText'), '10:00');
    assert.equal(page.els.get('factTime')!.hidden, false);
    assert.equal(hud.hidden, false);
    assert.equal(hud.disabled, false);
    assert.equal(text(page, 'hudTimeText'), '10:00');
    press();
    assert.equal(text(page, 'hudTimeText'), 'Press again to ask for more time');
    assert.equal(asked.length, 0, 'a press meant for the game does not call the owner');
    press();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(asked.length, 1);
    assert.equal(text(page, 'hudTimeText'), '10:00 · Asked for more time');
    assert.equal(hud.disabled, true, 'asked once is enough');
    say(page, 'gtp:quota', { remainingSeconds: 45 });
    assert.equal(hud.dataset.level, 'critical');
  });

  it('is not shown to somebody without a limit', async () => {
    const page = await open('free-hud', { status: 200, data: { accounts: true, user: { name: 'Bo', role: 'member', dailyMinutes: null, disabled: false, active: true, usedSecondsToday: 0 }, remainingSeconds: null } });
    assert.equal(page.els.get('hudTime')!.hidden, true);
    assert.equal(page.els.get('factTime')!.hidden, true);
  });
});

describe('the owner', () => {
  it('sees a badge with the number of requests for more time', async () => {
    const page = await open('owner-requests', { status: 200, data: { accounts: true, user: { name: 'Owen', role: 'owner', dailyMinutes: null, disabled: false, active: true, usedSecondsToday: 0 }, remainingSeconds: null } }, '', {
      '/api/users': { status: 200, data: { users: [], requests: [{ name: 'Mia', at: 1, minutes: 15 }, { name: 'Jiho', at: 2, minutes: 30 }] } },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(text(page, 'acctBadge'), '2');
    assert.equal(page.els.get('acctBadge')!.hidden, false);
    assert.equal(page.els.get('acctUsersBadge')!.hidden, false);
    assert.equal(page.els.get('acctAsk')!.hidden, true, 'the owner has nobody to ask');
  });

  it('is told that nothing limits their time, in either language', async () => {
    const page = await open('owner', { status: 200, data: { accounts: true, user: { name: 'Owen', role: 'owner', dailyMinutes: null, disabled: false, active: true, usedSecondsToday: 0 }, remainingSeconds: null } });
    assert.equal(text(page, 'acctRole'), 'Owner · no time limit');
    assert.equal(page.els.get('acctUsers')!.hidden, false);
    setLang('ko');
    assert.equal(text(page, 'acctRole'), '주인 · 시간 제한 없음');
  });
});

it('keeps counting the held session during resume and pauses only when it ends', async (ctx) => {
  const page = await open('resume-quota', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false }, remainingSeconds: null } });
  ctx.mock.timers.enable({ apis: ['Date'], now: 0 });
  say(page, 'gtp:quota', { remainingSeconds: 290 });
  say(page, 'gtp:link', { state: 'ready' });
  ctx.mock.timers.tick(1000);
  say(page, 'gtp:link', { state: 'resuming' });
  ctx.mock.timers.tick(2000);
  setLang('ko');
  setLang('en');
  assert.equal(text(page, 'acctTime'), 'Time left 4:47');
  say(page, 'gtp:link', { state: 'closed' });
  ctx.mock.timers.tick(2000);
  setLang('ko');
  setLang('en');
  assert.equal(text(page, 'acctTime'), 'Time left 4:47');
});

it('puts the warnings over the picture while a game runs, the nearest one when several were passed, and takes them away again', async (ctx) => {
  const page = await open('banner', { status: 200, data: { accounts: true, user: { name: 'Mia', role: 'member', dailyMinutes: 90, disabled: false }, remainingSeconds: null } });
  ctx.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const banner = (): Record<string, any> => page.els.get('timeBanner')!;
  say(page, 'gtp:link', { state: 'ready' });
  say(page, 'gtp:quota', { remainingSeconds: 605 });
  assert.ok(!page.els.get('timeBanner')?.textContent, 'no point passed yet: nothing over the picture');
  say(page, 'gtp:quota', { remainingSeconds: 599 });
  assert.equal(banner().hidden, false);
  assert.equal(banner().textContent, '10 min left today. Save your game now.');
  assert.equal(banner().dataset.level, 'low');
  setLang('ko');
  assert.equal(banner().textContent, '오늘 남은 시간이 10분입니다. 지금 게임을 저장하세요.');
  setLang('en');
  ctx.mock.timers.tick(12_000);
  assert.equal(banner().hidden, true, 'gone by itself after a while');
  say(page, 'gtp:quota', { remainingSeconds: 50, bedtime: true }); // 5 min and 1 min passed in one reading
  assert.equal(banner().textContent, '1 min until bedtime. Save your game now: it ends in a minute.');
  assert.equal(banner().dataset.level, 'critical');
  assert.equal(banner().hidden, false);
  say(page, 'gtp:link', { state: 'closed' });
  assert.equal(banner().hidden, true, 'the game ended: nothing left to save');
});

describe('the login window', () => {
  let page: Page;
  before(async () => {
    page = await open('login', { status: 401, data: { accounts: true, login: true, needsSetup: true } });
  });

  it('asks for a name and password, and says what to do on a server that has nobody yet', () => {
    assert.equal(page.els.get('loginDialog')!.open, true);
    assert.equal(text(page, 'loginTitle'), 'Log in');
    assert.equal(text(page, 'loginGo'), 'Log in');
    assert.equal(text(page, 'loginNote'), 'Nobody is registered yet. Open the invitation link printed when the server was first started and set the owner password.');
    setLang('ko');
    assert.equal(text(page, 'loginTitle'), '로그인');
    assert.equal(text(page, 'loginGo'), '로그인');
    assert.equal(text(page, 'loginNote'), '아직 아무도 등록되지 않았습니다. 서버를 처음 켤 때 출력된 초대 링크로 들어와 주인 비밀번호를 정하세요.');
  });

  it('says what went wrong in the language in use, and says it again when the language changes', async () => {
    page.els.get('loginName')!.value = 'Mia';
    // There is no server to answer the login.
    await Promise.all(page.els.get('loginForm')!.heard.get('submit').map((f: Listener) => f({ preventDefault() {} })));
    assert.equal(text(page, 'loginMsg'), 'Could not connect to the server.');
    assert.equal(page.els.get('loginMsg')!.hidden, false);
    setLang('ko');
    assert.equal(text(page, 'loginMsg'), '서버에 연결하지 못했습니다.');
    assert.equal(page.els.get('loginMsg')!.dataset.kind, 'err');
  });
});

describe('an invitation link', () => {
  it('asks for a new password in the words of the language in use, also for a link that no longer works', async () => {
    // The invitation is read from the address bar when the module loads; the bridge says it is not (or no longer) good.
    const page = await open('invite', { status: 401, data: { accounts: true, login: true } }, '#invite=abc');
    assert.equal(text(page, 'loginTitle'), 'Choose a password');
    assert.equal(text(page, 'loginGo'), 'Save password and start');
    assert.equal(text(page, 'loginNote'), 'This invitation link can no longer be used. A link works once, within 48 hours. Ask for a new one.');
    assert.equal(page.els.get('loginGo')!.disabled, true);
    setLang('ko');
    assert.equal(text(page, 'loginTitle'), '비밀번호 정하기');
    assert.equal(text(page, 'loginGo'), '비밀번호 저장하고 시작');
    assert.equal(text(page, 'loginNote'), '이 초대 링크는 더 이상 쓸 수 없습니다. 링크는 한 번만, 48시간 안에 쓸 수 있습니다. 새 링크를 받으세요.');
  });
});
