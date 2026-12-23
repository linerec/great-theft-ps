// SPDX-License-Identifier: AGPL-3.0-only
//
// Logging in (see src/bridge/accounts.ts), the time left today, and the owner's list of people.
//
// On a bridge without accounts this does nothing. On one with accounts the page cannot be used before logging in: a
// window the person cannot close asks for name and password (or, from an invitation link, for a new password).
// What a person sees afterwards: their name, the time left today (counted down here between the bridge's messages),
// log out, and for the owner a window to invite people and set their minutes per day. A member can ask for more time; the
// owner sees a badge, and grants extra minutes for today (or dismisses the request), sets weekend minutes and the hours in
// which a member may start playing.

import { getLang, N_, onLang, t, type Vars } from '../src/i18n/index.ts';
import { browserPushEnv, currentSubscription, pushSupport, subscribe } from './notify.ts';
import { formatClock, initialOf, sessionActive, timeLeft, warningShownMs, warningsCrossed, warningText } from './player-logic.ts';
import { dismissOnOutside, toast } from './ui.ts';
import { dayLabel, fillPreset, formatMinutes, formatWhen, PLACE_TEXT, placeOf, presetLabel, SCHEDULE_PRESETS, weekRows } from './family-logic.ts';
import { HOME_HINT_KEY, homeDevice, homeScreenSteps, inviteUrl, renderInvite, wantHomeHint } from './invite.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

interface PublicUser {
  name: string;
  role: 'owner' | 'member';
  dailyMinutes: number | null;
  disabled: boolean;
  active: boolean;
  usedSecondsToday: number;
  weekendMinutes?: number | null;
  hours?: { from: string; to: string } | null;
  bedtime?: boolean;
  extraMinutesToday?: number;
  request?: { at: number; minutes: number } | null;
}

interface TimeRequest {
  name: string;
  at: number;
  minutes: number;
}

/** "1:05:09" or "5:09". */
export const formatRemaining = formatClock;

/** What a person is told about minutes: "No limit" or "90 min per day", in the language in use. */
export const describeLimit = (minutes: number | null): string => (minutes === null ? t('No limit') : t('{minutes} min per day', { minutes }));

/**
 * The hours in which a member may start playing, as they are told: "You can start playing 16:00 to 21:00", and with a
 * bedtime that the game also ends then.
 */
export const describeHours = (h: { from: string; to: string } | null | undefined, bedtime = false): string => {
  if (!h) return '';
  return bedtime ? t('You can play {from} to {to}; the game ends at {to}', { from: h.from, to: h.to }) : t('You can start playing {from} to {to}', { from: h.from, to: h.to });
};

/** "19:40": when a request was made, on this device's clock. */
const clockOf = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** A line of the owner's list of requests. */
export const describeRequest = (r: TimeRequest): string => t('{name} asks for more time ({time})', { name: r.name, time: clockOf(r.at) });

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(url, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, data };
}

let accountsOn = false;
let me: PublicUser | null = null;

// ---------------------------------------------------------------- the login window

const loginDialog = $<HTMLDialogElement>('loginDialog');
let loginMode: 'login' | 'invite' = 'login';
let inviteCode = '';
/** Has the window been asked for (startLogin, startInvite)? Until then its words are the page's own. */
let loginShown = false;
/** The note under the title, as a way to say it: it is said again when the language changes. */
let loginNote: () => string = () => '';
/** What the window said last about a mistake (a sentence for t(), and its values), for the same reason. */
let loginSaid: { en: string; vars: Vars | undefined; kind: 'err' | 'ok' } | null = null;

function paintLogin(): void {
  if (!loginShown) return;
  $('loginTitle').textContent = loginMode === 'invite' ? t('Choose a password') : t('Log in');
  $<HTMLButtonElement>('loginGo').textContent = loginMode === 'invite' ? t('Save password and start') : t('Log in');
  $('loginNote').textContent = loginNote();
  paintSaid();
}

function paintSaid(): void {
  const el = $<HTMLElement>('loginMsg');
  el.textContent = loginSaid ? t(loginSaid.en, loginSaid.vars) : '';
  el.hidden = !loginSaid;
  el.dataset.kind = loginSaid?.kind ?? 'err';
}

/** `en` is a sentence marked with N_ (or nothing, to clear the message). */
function say(en = '', vars?: Vars, kind: 'err' | 'ok' = 'err'): void {
  loginSaid = en ? { en, vars, kind } : null;
  paintSaid();
}

function showLogin(): void {
  if (loginDialog.open) return;
  loginDialog.addEventListener('cancel', (e) => e.preventDefault()); // there is nothing behind it to go back to
  loginDialog.showModal();
}

async function startInvite(code: string): Promise<void> {
  inviteCode = code;
  const info = await call('POST', '/api/invite-info', { code });
  loginMode = 'invite';
  $('loginNameRow').hidden = true;
  $('loginPass2Row').hidden = false;
  $<HTMLInputElement>('loginPass').autocomplete = 'new-password';
  if (info.status === 200) {
    const name = String(info.data.name);
    loginNote = () => t('{name}, choose a password for this device (at least 8 characters).', { name });
  } else {
    loginNote = () => t('This invitation link can no longer be used. A link works once, within 48 hours. Ask for a new one.');
    $<HTMLButtonElement>('loginGo').disabled = true;
  }
  loginShown = true;
  paintLogin();
  showLogin();
}

function startLogin(needsSetup: boolean): void {
  loginMode = 'login';
  loginNote = () => (needsSetup ? t('Nobody is registered yet. Open the invitation link printed when the server was first started and set the owner password.') : '');
  loginShown = true;
  paintLogin();
  showLogin();
  $<HTMLInputElement>('loginName').focus();
}

$<HTMLFormElement>('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = $<HTMLButtonElement>('loginGo');
  const password = $<HTMLInputElement>('loginPass').value;
  say('');
  button.disabled = true;
  try {
    if (loginMode === 'invite') {
      if (password !== $<HTMLInputElement>('loginPass2').value) return say(N_('The two passwords do not match.'));
      const r = await call('POST', '/api/accept-invite', { code: inviteCode, password });
      if (r.status !== 200) return say(r.data?.error === 'bad-password' ? N_('The password must be at least 8 characters.') : N_('This invitation link can no longer be used.'));
      history.replaceState(null, '', location.pathname + location.search);
      // Once logged in, the page says how to keep it on the home screen (once; see invite.ts).
      try {
        localStorage.setItem(HOME_HINT_KEY, 'pending');
      } catch {
        /* a browser that keeps nothing: no hint */
      }
    } else {
      const r = await call('POST', '/api/login', { name: $<HTMLInputElement>('loginName').value.trim(), password });
      if (r.status === 429) return say(N_('Too many attempts. Try again in {seconds} seconds.'), { seconds: r.data?.retryAfterSeconds ?? 30 });
      if (r.status !== 200) return say(N_('The name or password is wrong.'));
    }
    location.reload();
  } catch {
    say(N_('Could not connect to the server.'));
  } finally {
    $<HTMLInputElement>('loginPass').value = '';
    $<HTMLInputElement>('loginPass2').value = '';
    button.disabled = false;
  }
});

// ---------------------------------------------------------------- who is logged in, and the time left

let remaining: number | null = null;
let remainingAt = 0;
/** Is a stream running? The time left is counted down here only then (see timeLeft). */
let streaming = false;
/** The time left at the last look, to see which warning point was passed since. */
let lastLeft: number | null = null;
/** Is it the member's bedtime, not their minutes, that ends the game (the bridge says so with the time left)? */
let bedtimeNext = false;

function paintTime(): void {
  if (!me) return;
  const el = $<HTMLElement>('acctTime');
  const quota = $<HTMLElement>('acctQuota');
  if (remaining === null) {
    el.textContent = describeLimit(me.dailyMinutes);
    el.className = 'chip';
    quota.hidden = true;
    lastLeft = null;
    paintTimeInGame(null);
    return;
  }
  const left = timeLeft({ remaining, heardAt: remainingAt, now: Date.now(), streaming }) ?? 0;
  el.textContent = t('Time left {time}', { time: formatRemaining(left) });
  el.className = left <= 60 ? 'chip off' : left <= 300 ? 'chip wait' : 'chip good';
  paintTimeInGame(left);
  // The menu shows it as a bar of the day's minutes.
  quota.hidden = false;
  $('acctQuotaText').textContent = formatRemaining(left);
  const total = (me.dailyMinutes ?? 0) * 60;
  const bar = $<HTMLElement>('acctQuotaBar');
  bar.style.width = `${total > 0 ? Math.max(0, Math.min(100, (left / total) * 100)) : 0}%`;
  bar.dataset.level = left <= 60 ? 'critical' : left <= 300 ? 'low' : 'ok';
  // A word at ten minutes, at five and at one: a stream that ends with no warning is the worst way to find out. When one
  // reading passes several points (a jump), only the nearest is said.
  const point = lastLeft === null ? undefined : warningsCrossed(lastLeft, left).at(-1);
  if (point !== undefined) {
    // While a game runs the warning goes over the picture, where it is seen also in full screen; otherwise a toast.
    if (streaming) showBanner(point, bedtimeNext);
    else toast(warningText(point, bedtimeNext), point <= 60 ? 'err' : 'warn', 8000);
  }
  lastLeft = left;
}

/** The button over the picture asks before it sends: it shows the time, and a press meant for that must not call the owner. */
let askArmed: ReturnType<typeof setTimeout> | null = null;
/** The time left where the header is not in sight: on the cover, over the picture, and (by event) in the touch pad's menu. */
function paintTimeInGame(left: number | null): void {
  const text = left === null ? '' : formatRemaining(left);
  const canAsk = me?.role === 'member' && me.dailyMinutes !== null;
  const asked = !!me?.request;
  $<HTMLButtonElement>('factTime').hidden = left === null;
  $('factTimeText').textContent = text;
  const hud = $<HTMLButtonElement>('hudTime');
  hud.hidden = left === null;
  hud.disabled = !canAsk || asked;
  hud.dataset.level = left === null || left > 300 ? 'ok' : left <= 60 ? 'critical' : 'low';
  $('hudTimeText').textContent = asked ? `${text} · ${t('Asked for more time')}` : askArmed ? t('Press again to ask for more time') : text;
  document.dispatchEvent?.(new CustomEvent('gtp:time', { detail: left === null ? null : { text, canAsk, asked } }));
}
$<HTMLButtonElement>('hudTime').addEventListener('click', () => {
  if (askArmed) {
    clearTimeout(askArmed);
    askArmed = null;
    void askForTime();
  } else {
    askArmed = setTimeout(() => {
      askArmed = null;
      paintTime();
    }, 4000);
  }
  paintTime();
});
$<HTMLButtonElement>('factTime').addEventListener('click', () => $<HTMLButtonElement>('acctBtn').click());
document.addEventListener('gtp:ask-time', () => void askForTime());

// ---------------------------------------------------------------- the warning over the picture

/** The warning on show over the picture (a point in seconds, and whether it is the bedtime), to be said again in a new language. */
let banner: { point: number; bedtime: boolean } | null = null;
let bannerTimer: ReturnType<typeof setTimeout> | null = null;

function paintBanner(): void {
  const el = $<HTMLElement>('timeBanner');
  el.textContent = banner ? warningText(banner.point, banner.bedtime) : '';
  el.dataset.level = banner && banner.point <= 60 ? 'critical' : 'low';
  el.hidden = !banner;
}

/** Shown for a while over the game; it takes no input (see .time-banner), so playing goes on under it. */
function showBanner(point: number, bedtime: boolean): void {
  banner = { point, bedtime };
  paintBanner();
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(hideBanner, warningShownMs(point));
}

function hideBanner(): void {
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = null;
  banner = null;
  paintBanner();
}

// A stream starts or ends: take what has been counted so far as the new starting point, and count from here only while it runs.
document.addEventListener('gtp:link', (e) => {
  const on = sessionActive((e as CustomEvent<{ state: string }>).detail.state);
  if (on === streaming) return;
  const left = timeLeft({ remaining, heardAt: remainingAt, now: Date.now(), streaming });
  streaming = on;
  if (!on) hideBanner(); // nothing left to save once the game has ended
  if (left !== null) {
    remaining = left;
    remainingAt = Date.now();
  }
  paintTime();
});

function setRemaining(seconds: number | null, bedtime = false): void {
  remaining = seconds;
  bedtimeNext = bedtime;
  remainingAt = Date.now();
  paintTime();
}

const acctMenu = $<HTMLElement>('acctMenu');
const acctBtn = $<HTMLButtonElement>('acctBtn');
function openMenu(open: boolean): void {
  acctMenu.hidden = !open;
  acctBtn.setAttribute('aria-expanded', String(open));
}
let stopDismiss: (() => void) | null = null;
acctBtn.addEventListener('click', () => {
  const open = acctMenu.hidden;
  openMenu(open);
  stopDismiss?.();
  stopDismiss = open ? dismissOnOutside(acctMenu, acctBtn, () => openMenu(false)) : null;
});

function paintRole(): void {
  if (!me) return;
  $('acctRole').textContent = me.role === 'owner' ? t('Owner · no time limit') : describeLimit(me.dailyMinutes);
  const hours = $<HTMLElement>('acctHours');
  hours.textContent = describeHours(me.hours, me.bedtime === true);
  hours.hidden = !me.hours;
  const ask = $<HTMLButtonElement>('acctAsk');
  ask.hidden = me.role === 'owner' || me.dailyMinutes === null;
  ask.disabled = !!me.request;
  $('acctAskText').textContent = me.request ? t('Asked for more time') : t('Ask for more time');
}

// ---------------------------------------------------------------- asking for more time (a member)

let askPoll: ReturnType<typeof setInterval> | null = null;

/** While a request is open, look now and then whether the owner answered it, and say so. */
function watchRequest(): void {
  if (askPoll || !me?.request) return;
  askPoll = setInterval(async () => {
    const r = await call('GET', '/api/me').catch(() => null);
    if (!r || r.status !== 200 || !me) return;
    const before = me.extraMinutesToday ?? 0;
    const now = r.data.user as PublicUser;
    if (now.request) return;
    if (askPoll) clearInterval(askPoll);
    askPoll = null;
    me = { ...me, ...now };
    paintRole();
    setRemaining(r.data.remainingSeconds ?? null);
    const added = (now.extraMinutesToday ?? 0) - before;
    toast(added > 0 ? t('{minutes} more min for today.', { minutes: added }) : t('Your request for more time was answered.'), added > 0 ? 'ok' : 'info', 8000);
  }, 30_000);
}

async function askForTime(): Promise<void> {
  if (!me || me.request) return;
  const r = await call('POST', '/api/me/ask-time', { minutes: 15 }).catch(() => null);
  if (r?.status === 200 || r?.status === 429) {
    me = { ...me, request: r.status === 200 ? r.data.request : (me.request ?? { at: Date.now(), minutes: 15 }) };
    paintRole();
    paintTime();
    toast(t('Asked. The owner sees it in the list of users.'), 'ok', 6000);
    watchRequest();
  } else {
    toast(t('Could not ask for more time.'), 'err', 6000);
  }
}
$<HTMLButtonElement>('acctAsk').addEventListener('click', () => void askForTime());

// ---------------------------------------------------------------- requests on the owner's side

let requestList: TimeRequest[] = [];

/** The count on the account button and in the menu: requests for more time that wait for the owner. */
function paintBadge(): void {
  const n = requestList.length;
  for (const id of ['acctBadge', 'acctUsersBadge']) {
    const b = $<HTMLElement>(id);
    b.textContent = String(n);
    b.hidden = n === 0;
    b.title = t('Requests for more time: {count}', { count: n });
  }
}

/** The owner's look at the requests (also when the window of users is closed: the badge shows them). */
async function refreshRequests(): Promise<void> {
  const r = await call('GET', '/api/users').catch(() => null);
  if (!r || r.status !== 200) return;
  requestList = (r.data.requests ?? []) as TimeRequest[];
  paintBadge();
  if (usersDialog.open) paintRequests();
}

/** Extra minutes for today, given by the owner. */
async function grant(name: string, minutes: number): Promise<void> {
  const r = await call('POST', '/api/users/extra', { name, minutes });
  toast(r.status === 200 ? t('{name}: {minutes} more min for today.', { name, minutes }) : t('Could not give more time.'), r.status === 200 ? 'ok' : 'err', 5000);
  await refreshUsers();
}

function paintRequests(): void {
  const box = $<HTMLElement>('usersRequests');
  box.replaceChildren();
  box.hidden = requestList.length === 0;
  for (const q of requestList) {
    const row = document.createElement('div');
    row.className = 'request row wrap';
    const p = document.createElement('span');
    p.textContent = describeRequest(q);
    row.append(
      p,
      button(t('+15 min'), () => void grant(q.name, 15)),
      button(t('+30 min'), () => void grant(q.name, 30)),
      button(t('Dismiss'), async () => {
        await call('POST', '/api/users/dismiss', { name: q.name });
        await refreshUsers();
      }, 'btn small ghost'),
    );
    box.append(row);
  }
}

function showMe(user: PublicUser, remainingSeconds: number | null): void {
  me = user;
  $('acct').hidden = false;
  $('acctName').textContent = user.name;
  $('acctMenuName').textContent = user.name;
  paintRole();
  $('acctAvatar').textContent = $('acctAvatar2').textContent = initialOf(user.name);
  $<HTMLButtonElement>('acctUsers').hidden = user.role !== 'owner';
  setRemaining(remainingSeconds);
  setInterval(paintTime, 1000);
  if (user.role === 'owner') {
    void refreshRequests();
    setInterval(() => void refreshRequests(), 60_000);
  }
  watchRequest();
  maybeHomeHint();
  void checkPush();
  openRequestsIfAsked(location.hash);
}

// The bridge tells the page how much is left (see server.ts): the number it sends wins over what was counted down here.
window.addEventListener('gtp:quota', (e) => {
  const d = (e as CustomEvent<{ remainingSeconds: number | null; bedtime?: boolean }>).detail;
  setRemaining(typeof d.remainingSeconds === 'number' ? d.remainingSeconds : null, d.bedtime === true);
});

$<HTMLButtonElement>('acctOut').addEventListener('click', async () => {
  await call('POST', '/api/logout', {});
  location.reload();
});

// ---------------------------------------------------------------- the owner's people

const usersDialog = $<HTMLDialogElement>('usersDialog');

function cell(text: string, className = ''): HTMLTableCellElement {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function button(label: string, onClick: () => void, cls = 'btn small'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

/** The invitation link on show, to be shown again when the language changes. */
let invited: { name: string; code: string } | null = null;

function showInviteLink(name: string, code: string): void {
  invited = { name, code };
  const box = $<HTMLElement>('usersInvite');
  box.hidden = false;
  renderInvite(box, name, inviteUrl(location.origin, code), (label, onClick) => button(label, onClick));
}

// ---------------------------------------------------------------- once, after choosing a password: the home screen

function paintHomeHint(): void {
  $('homeHintSteps').textContent = homeScreenSteps(homeDevice(navigator.userAgent, navigator.maxTouchPoints ?? 0));
}

function maybeHomeHint(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(HOME_HINT_KEY);
  } catch {
    return;
  }
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as { standalone?: boolean }).standalone === true;
  if (!wantHomeHint(stored, standalone)) return;
  try {
    localStorage.setItem(HOME_HINT_KEY, 'shown');
  } catch {
    /* shown this once anyway */
  }
  paintHomeHint();
  const dialog = $<HTMLDialogElement>('homeHintDialog');
  $<HTMLButtonElement>('homeHintOk').addEventListener('click', () => dialog.close(), { once: true });
  dialog.showModal();
}

/** A number field for minutes, empty for "none". */
function minutesInput(value: number | null | undefined, label: string, empty: string): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '0';
  input.max = '1440';
  input.step = '5';
  input.value = value === null || value === undefined ? '' : String(value);
  input.placeholder = empty;
  input.setAttribute('aria-label', label);
  return input;
}

function timeInput(value: string, label: string): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'time';
  input.value = value;
  input.setAttribute('aria-label', label);
  return input;
}

/**
 * The finer limits of one member: minutes on Saturdays and Sundays, the hours in which they may start playing, and
 * schedules to pick with one click (they fill in `daily`, the member's minutes per day, and the weekend's; Save keeps them).
 */
function moreLimits(u: PublicUser, daily: HTMLInputElement): HTMLElement {
  const box = document.createElement('details');
  box.className = 'more-limits';
  const summary = document.createElement('summary');
  summary.textContent = u.hours || (u.weekendMinutes ?? null) !== null ? t('Weekend and hours (set)') : t('Weekend and hours');
  const weekend = minutesInput(u.weekendMinutes, t('Weekend time for {name} (minutes)', { name: u.name }), t('Same as weekdays'));
  const from = timeInput(u.hours?.from ?? '', t('{name} can start playing from', { name: u.name }));
  const to = timeInput(u.hours?.to ?? '', t('{name} can start playing until', { name: u.name }));
  const bedtime = document.createElement('input');
  bedtime.type = 'checkbox';
  bedtime.checked = u.bedtime === true;
  const bedtimeLabel = document.createElement('label');
  bedtimeLabel.className = 'check';
  bedtimeLabel.append(bedtime, document.createTextNode(` ${t('End a running game when the hours end')}`));
  const weekendLabel = document.createElement('label');
  weekendLabel.append(document.createTextNode(`${t('Sat and Sun')} `), weekend, document.createTextNode(` ${t('min')}`));
  const hoursLabel = document.createElement('label');
  hoursLabel.append(document.createTextNode(`${t('Can start playing')} `), from, document.createTextNode(' - '), to);
  const presets = document.createElement('div');
  presets.className = 'row wrap presets';
  presets.append(...SCHEDULE_PRESETS.map((p) => button(presetLabel(p), () => {
    fillPreset(p, { daily, weekend });
    save.textContent = t('Save');
  }, 'btn small ghost')));
  const presetNote = document.createElement('p');
  presetNote.className = 'muted small';
  presetNote.textContent = t('A schedule fills in the minutes; press Save to keep it.');
  const note = document.createElement('p');
  note.className = 'muted small';
  note.textContent = t('Empty: the same minutes every day, and any time of day. A running game gets warnings 10, 5 and 1 min before its end.');
  const save = button(t('Save'), async () => {
    const w = weekend.value.trim();
    const d = daily.value.trim();
    const results = await Promise.all([
      call('POST', '/api/users/minutes', { name: u.name, minutes: d === '' ? null : Number(d) }),
      call('POST', '/api/users/weekend', { name: u.name, minutes: w === '' ? null : Number(w) }),
      call('POST', '/api/users/hours', from.value && to.value ? { name: u.name, from: from.value, to: to.value, bedtime: bedtime.checked } : { name: u.name, hours: null, bedtime: bedtime.checked }),
    ]);
    save.textContent = results.every((x) => x.status === 200) ? t('Saved') : t('Failed');
    setTimeout(() => void refreshUsers(), 900);
  });
  box.append(summary, presets, presetNote, weekendLabel, hoursLabel, bedtimeLabel, note, save);
  return box;
}

/** The owner's week view: minutes each person played on each of the last 7 days, with a bar, and the week's total. */
function paintWeek(week: { days: string[]; people: Array<{ name: string; seconds: number[] }> } | undefined): void {
  const table = $<HTMLTableElement>('usersWeek');
  table.replaceChildren();
  if (!week) return;
  const head = document.createElement('tr');
  const th = (text: string): HTMLTableCellElement => {
    const el = document.createElement('th');
    el.textContent = text;
    return el;
  };
  head.append(th(t('Name')), ...week.days.map((d, i) => th(dayLabel(d, i === week.days.length - 1))), th(t('Total')));
  const thead = document.createElement('thead');
  thead.append(head);
  const body = document.createElement('tbody');
  for (const row of weekRows(week.people)) {
    const tr = document.createElement('tr');
    tr.append(cell(row.name));
    row.minutes.forEach((m, i) => {
      const td = cell(m > 0 ? formatMinutes(m) : '-', 'day');
      const bar = document.createElement('span');
      bar.className = 'wk-bar';
      bar.style.width = `${row.fill[i] ?? 0}%`;
      td.append(bar);
      tr.append(td);
    });
    tr.append(cell(row.total > 0 ? formatMinutes(row.total) : '-', 'total'));
    body.append(tr);
  }
  table.append(thead, body);
}

interface SessionView {
  id: string;
  createdAt: number | null;
  device: string | null;
  ip: string | null;
  lastSeenAt: number | null;
  lastIp: string | null;
  lastDevice: string | null;
}
interface PlayView {
  start: number;
  seconds: number;
  device: string;
  ip: string;
}

/** An address with where it is: "203.0.113.7 (somewhere else)". */
const addressText = (ip: string | null, here: string): string => (ip ? `${ip} (${t(PLACE_TEXT[placeOf(ip, here)])})` : t(PLACE_TEXT.unknown));

function table(headings: string[], rows: HTMLTableRowElement[]): HTMLTableElement {
  const el = document.createElement('table');
  el.className = 'users activity';
  const head = document.createElement('tr');
  for (const h of headings) {
    const th = document.createElement('th');
    th.textContent = h;
    head.append(th);
  }
  const thead = document.createElement('thead');
  thead.append(head);
  const body = document.createElement('tbody');
  body.append(...rows);
  el.append(thead, body);
  return el;
}

/**
 * Where a person is logged in and what they played (the owner's "Logins and plays"): each browser with when it logged in
 * and was last used, from which address, and a button to log it out; and the games of the last 40 days.
 */
async function paintActivity(box: HTMLElement, name: string): Promise<void> {
  box.replaceChildren(document.createTextNode(t('Loading…')));
  const r = await call('GET', `/api/users/activity?name=${encodeURIComponent(name)}`);
  box.replaceChildren();
  if (r.status !== 200) return void box.append(document.createTextNode(t('The list could not be loaded.')));
  const here = String(r.data.here ?? '');
  const sessions = (r.data.sessions ?? []) as SessionView[];
  const plays = (r.data.plays ?? []) as PlayView[];
  const h1 = document.createElement('h3');
  h1.textContent = t('{name} is logged in on {count} browser(s)', { name, count: sessions.length });
  box.append(h1);
  if (sessions.length) {
    box.append(table([t('Browser'), t('Logged in'), t('Last used'), t('Address'), ''], sessions.map((s) => {
      const tr = document.createElement('tr');
      const device = s.lastDevice && s.device && s.lastDevice !== s.device ? `${s.device} → ${s.lastDevice}` : s.lastDevice ?? s.device ?? t(PLACE_TEXT.unknown);
      const first = s.ip && s.lastIp && s.ip !== s.lastIp ? `${addressText(s.ip, here)} → ` : '';
      const end = document.createElement('td');
      end.append(button(t('Log out'), async () => {
        await call('POST', '/api/users/end-sessions', { name, id: s.id });
        void paintActivity(box, name);
      }, 'btn small ghost'));
      tr.append(cell(device), cell(formatWhen(s.createdAt)), cell(formatWhen(s.lastSeenAt)), cell(first + addressText(s.lastIp ?? s.ip, here)), end);
      return tr;
    })));
    const all = button(t('Log out everywhere'), async () => {
      await call('POST', '/api/users/end-sessions', { name });
      void paintActivity(box, name);
    });
    const hint = document.createElement('p');
    hint.className = 'muted small';
    hint.textContent = t('Someone who knows the password can log in again. To keep them out, also make a new invite link: it sets a new password and logs out every browser.');
    box.append(all, hint);
  }
  const h2 = document.createElement('h3');
  h2.textContent = t('Games played (40 days)');
  box.append(h2);
  if (!plays.length) {
    const none = document.createElement('p');
    none.className = 'muted small';
    none.textContent = t('None recorded yet. Games are recorded from now on.');
    return void box.append(none);
  }
  box.append(table([t('Started'), t('Length'), t('Browser'), t('Address')], plays.slice(0, 100).map((p) => {
    const tr = document.createElement('tr');
    tr.append(cell(formatWhen(p.start)), cell(formatMinutes(Math.max(1, Math.round(p.seconds / 60)))), cell(p.device), cell(addressText(p.ip, here)));
    return tr;
  })));
}

/** The owner's "Logins and plays" under a person's row, opened and closed by a button in the row. */
function activityToggle(name: string, row: HTMLTableRowElement): HTMLButtonElement {
  let open: HTMLTableRowElement | null = null;
  return button(t('Logins and plays'), () => {
    if (open) {
      open.remove();
      open = null;
      return;
    }
    open = document.createElement('tr');
    open.className = 'activity-row';
    const td = document.createElement('td');
    td.colSpan = 5;
    const box = document.createElement('div');
    box.className = 'activity';
    td.append(box);
    open.append(td);
    row.after(open);
    void paintActivity(box, name);
  }, 'btn small ghost');
}

async function refreshUsers(): Promise<void> {
  const r = await call('GET', '/api/users');
  const body = $<HTMLTableSectionElement>('usersBody');
  body.replaceChildren();
  if (r.status !== 200) return void (body.append(cell(t('The list could not be loaded.'))));
  requestList = (r.data.requests ?? []) as TimeRequest[];
  paintBadge();
  paintRequests();
  paintWeek(r.data.week);
  for (const u of r.data.users as PublicUser[]) {
    const tr = document.createElement('tr');
    tr.append(cell(u.role === 'owner' ? t('{name} (owner)', { name: u.name }) : u.name));
    const minutes = document.createElement('td');
    if (u.role === 'owner') {
      minutes.textContent = t('No limit');
    } else {
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '1440';
      input.step = '5';
      input.value = u.dailyMinutes === null ? '' : String(u.dailyMinutes);
      input.placeholder = t('No limit');
      input.setAttribute('aria-label', t('Daily time for {name} (minutes)', { name: u.name }));
      const save = button(t('Save'), async () => {
        const v = input.value.trim();
        const res = await call('POST', '/api/users/minutes', { name: u.name, minutes: v === '' ? null : Number(v) });
        save.textContent = res.status === 200 ? t('Saved') : t('Failed');
        setTimeout(() => void refreshUsers(), 900);
      });
      minutes.append(input, document.createTextNode(` ${t('min')} `), save, moreLimits(u, input));
    }
    minutes.dataset.label = t('Daily play time');
    tr.append(minutes);
    const used = cell(u.usedSecondsToday > 0 ? t('{minutes} min', { minutes: Math.round(u.usedSecondsToday / 60) }) : '-');
    if (u.role !== 'owner' && u.dailyMinutes !== null) {
      // Extra minutes for today only: they are gone at midnight.
      if (u.extraMinutesToday) used.append(document.createTextNode(` · ${t('+{minutes} min today', { minutes: u.extraMinutesToday })}`));
      const extra = document.createElement('div');
      extra.className = 'row';
      extra.append(button(t('+15 min'), () => void grant(u.name, 15)), button(t('+30 min'), () => void grant(u.name, 30)));
      used.append(extra);
    }
    // On a phone each person is a card (app.css), and these stand where the head of the column was.
    used.dataset.label = t('Used today');
    tr.append(used);
    const state = cell(u.disabled ? t('Suspended') : u.active ? t('Active') : t('Invite pending'), u.disabled ? 'bad' : '');
    state.dataset.label = t('Status');
    tr.append(state);
    const actions = document.createElement('td');
    actions.append(activityToggle(u.name, tr), document.createTextNode(' '));
    if (u.role !== 'owner') {
      actions.append(
        button(t('Invite link'), async () => {
          const res = await call('POST', '/api/users/invite', { name: u.name });
          if (res.status === 200) showInviteLink(u.name, res.data.code);
        }),
        document.createTextNode(' '),
        button(u.disabled ? t('Allow again') : t('Suspend'), async () => {
          await call('POST', '/api/users/disable', { name: u.name, disabled: !u.disabled });
          void refreshUsers();
        }),
        document.createTextNode(' '),
        button(t('Delete'), async () => {
          if (!confirm(t('Delete {name}?', { name: u.name }))) return;
          await call('POST', '/api/users/remove', { name: u.name });
          void refreshUsers();
        }, 'btn small ghost'),
      );
    }
    tr.append(actions);
    body.append(tr);
  }
}

function openUsers(): void {
  openMenu(false);
  $<HTMLElement>('usersInvite').hidden = true;
  invited = null;
  if (!usersDialog.open) usersDialog.showModal();
  void refreshUsers();
}
$<HTMLButtonElement>('acctUsers').addEventListener('click', openUsers);

// ---------------------------------------------------------------- notifications on this device (web/notify.ts)
//
// The owner's phone is told about a request for more time; tapping the notification opens this page at #requests, or
// brings it to the front with a message from the service worker, and the list of requests opens.

/** What the menu last said about notifications (a sentence for t()), to say it again when the language changes. */
let pushSaid: string | null = null;
let pushOn = false;
function paintPush(): void {
  $('acctPushText').textContent = pushOn ? t('Send a test notification') : t('Turn on notifications on this device');
  $<HTMLButtonElement>('acctPushOff').hidden = !pushOn;
  const note = $<HTMLElement>('acctPushNote');
  note.textContent = pushSaid ? t(pushSaid) : '';
  note.hidden = !pushSaid;
}
onLang(paintPush);
const PUSH_WHY: Record<string, string> = {
  'needs-home-screen': N_('On an iPhone, notifications work only in the app on the home screen: Share, Add to Home Screen, then open it from there.'),
  unsupported: N_('This browser cannot show notifications from a page.'),
  denied: N_('Notifications are blocked for this site. Allow them in the settings (on an iPhone: Settings, Notifications, GTP).'),
};
async function checkPush(): Promise<void> {
  try {
    pushOn = pushSupport(browserPushEnv()) === 'ok' && (await currentSubscription()) !== null;
  } catch {
    pushOn = false;
  }
  paintPush();
}
$<HTMLButtonElement>('acctPush').addEventListener('click', async () => {
  const support = pushSupport(browserPushEnv());
  if (support !== 'ok') {
    pushSaid = PUSH_WHY[support] ?? null;
    return paintPush();
  }
  if (pushOn) {
    const r = await call('POST', '/api/push/test', {});
    pushSaid = r.status === 200 && r.data.sent > 0 ? N_('A test was sent. If nothing shows, check that notifications are allowed for GTP.') : N_('The test could not be sent.');
    return paintPush();
  }
  const key = await call('GET', '/api/push/key');
  if (key.status !== 200) {
    pushSaid = N_('Notifications could not be turned on.');
    return paintPush();
  }
  const sub = await subscribe(String(key.data.publicKey));
  if (sub === 'denied') pushSaid = PUSH_WHY.denied!;
  else if (sub === 'failed') pushSaid = N_('Notifications could not be turned on.');
  else {
    const r = await call('POST', '/api/push/subscribe', { subscription: sub, lang: getLang() });
    pushOn = r.status === 200;
    pushSaid = pushOn ? (me?.role === 'owner' ? N_('Notifications are on: a request for more time shows here, and tapping it opens the requests.') : N_('Notifications are on: you are told here when you get more time.')) : N_('Notifications could not be turned on.');
    if (pushOn) void call('POST', '/api/push/test', {});
  }
  paintPush();
});
$<HTMLButtonElement>('acctPushOff').addEventListener('click', async () => {
  const sub = await currentSubscription().catch(() => null);
  if (sub) {
    await call('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe().catch(() => false);
  }
  pushOn = false;
  pushSaid = N_('Notifications are off on this device.');
  paintPush();
});
/** A tapped notification asks for the requests: open them (the owner's list of people, requests on top). */
function openRequestsIfAsked(path: string): void {
  if (!path.endsWith('#requests') || me?.role !== 'owner') return;
  history.replaceState(null, '', location.pathname + location.search);
  openUsers();
}
navigator.serviceWorker?.addEventListener('message', (e) => {
  const d = e.data as { type?: string; url?: string } | null;
  if (d?.type === 'gtp-open' && typeof d.url === 'string') openRequestsIfAsked(d.url);
});
/** What the owner's window said last about a mistake (a sentence for t()), to say it again when the language changes. */
let usersSaid: string | null = null;
function paintUsersMsg(): void {
  const msg = $<HTMLElement>('usersMsg');
  if (usersSaid) msg.textContent = t(usersSaid);
  msg.hidden = !usersSaid;
}

$<HTMLButtonElement>('usersClose').addEventListener('click', () => usersDialog.close());
$<HTMLFormElement>('usersAdd').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $<HTMLInputElement>('usersNewName').value.trim();
  const v = $<HTMLInputElement>('usersNewMinutes').value.trim();
  const r = await call('POST', '/api/users/invite', { name, minutes: v === '' ? null : Number(v) });
  if (r.status !== 200) {
    usersSaid = r.data?.error === 'bad-name' ? N_('A name can use letters, digits, - and _, up to 24 characters.') : N_('Could not create the invitation.');
    paintUsersMsg();
    return;
  }
  usersSaid = null;
  paintUsersMsg();
  $<HTMLInputElement>('usersNewName').value = '';
  showInviteLink(name, r.data.code);
  void refreshUsers();
});

// ---------------------------------------------------------------- start

// Anything that is answered "log in" (a session that ended while the page was open) brings the window back.
const realFetch = window.fetch.bind(window);
window.fetch = async (...args: Parameters<typeof fetch>) => {
  const res = await realFetch(...args);
  if (accountsOn && res.status === 401) {
    void res.clone().json().then((d: { login?: boolean }) => d?.login && showLogin()).catch(() => {});
  }
  return res;
};

// What was written once and kept (the person's role, the time left, the login window's note, the open list) is written again.
onLang(() => {
  paintLogin();
  paintRole();
  paintTime();
  if (banner) paintBanner();
  if ($<HTMLDialogElement>('homeHintDialog').open) paintHomeHint();
  if (usersDialog.open) {
    void refreshUsers();
    if (invited) showInviteLink(invited.name, invited.code);
    paintUsersMsg();
  }
});

void (async () => {
  const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
  let r: { status: number; data: any };
  try {
    r = await realFetch('/api/me').then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
  } catch {
    return;
  }
  if (!r.data || r.data.accounts !== true) return; // no accounts here: nothing to log in to
  accountsOn = true;
  if (invite) return void startInvite(invite);
  if (r.status === 200) return void showMe(r.data.user as PublicUser, r.data.remainingSeconds ?? null);
  startLogin(!!r.data.needsSetup);
})();
