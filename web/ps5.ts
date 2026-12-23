// SPDX-License-Identifier: AGPL-3.0-only
//
// The PS5 page: which console, is it ready, the route to it, and the one button that moves things forward.
// Talks to the bridge's /api/ only. Never sees a key: the bridge keeps them.

import { getBridgeToken, noteRunningTitle, setConsoleMac, stage, whyNoApi } from './tester.ts';
import { runningTitleOf } from './game-profile.ts';
import { OVERLAY_FADE_MS, overlayMayFade, type PlayedSession, sessionSummary, SessionTally } from './stage-look.ts';
import { closedWithError, CONNECTED_KEY, consoleKind, describeClosed, type Holder, needsLogin, presenceShown, sessionActive, setupDone, type SetupStep, setupSteps, type StepState, stepsView } from './player-logic.ts';
import { parseHash } from './settings-logic.ts';
import { save, saved } from './ui.ts';
import { N_, onLang, t } from '../src/i18n/index.ts';
import { detectRoute, PATHS, pathById, STEPS, VERDICTS, type PathId, type RoutePath, type StepId, type Zone } from './routes.ts';
import { paintHomeHint } from './touch-hints.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

interface ConsoleInfo {
  mac: string;
  nickname: string;
  target: string;
  host: string;
  registeredAt: string;
  verifiedAt?: string;
  /** The PSN accounts this console is registered for (the bridge keeps one registration per account). */
  profiles?: PsnProfile[];
  /** The one this person plays as. */
  profile?: string;
}
interface PsnProfile {
  id: string;
  label: string;
  hint: string;
}
type Presence = 'checking' | 'ready' | 'standby' | 'absent';
interface ApiReply {
  ok: boolean;
  status: number;
  data: Record<string, any>;
}

async function api(method: string, path: string, body?: unknown): Promise<ApiReply> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = getBridgeToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { ok: res.ok, status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
}

const S = {
  apiOk: false,
  /** An account bridge with nobody logged in: the login window is up, and nothing behind it says that something is wrong. */
  login: false,
  /** The console the stream was started for (its card says "Playing" while it runs). */
  liveMac: '',
  /** The last answer from /api/consoles (null: no answer), to explain why the bridge is not usable. */
  lastApi: null as { status: number; data: Record<string, any> } | null,
  consoles: [] as ConsoleInfo[],
  presence: {} as Record<string, Presence>,
  selected: '',
  /** May this person name the PSN accounts (the owner, or anyone on a bridge without logins)? */
  owner: false,
  /** The PSN account being renamed: `mac/profile`, or '' when none is. */
  renaming: '',
  interfaces: [] as Array<{ address: string; netmask: string }>,
  link: { state: 'idle', detail: '', name: '', holder: null as Holder | null },
  busy: false,
  message: '' as string,
  messageKind: '' as '' | 'ok' | 'err',
};

const selectedConsole = (): ConsoleInfo | undefined => S.consoles.find((c) => c.mac === S.selected) ?? S.consoles[0];
/** The name of the console the page is set to connect to, for the bar over the picture. */
export const consoleName = (): string => selectedConsole()?.nickname || 'PS5';

// ------------------------------------------------------------------ loading

async function probe(c: ConsoleInfo): Promise<void> {
  S.presence[c.mac] = 'checking';
  render();
  // A direct question to the console's address: no broadcast.
  const r = await api('GET', `/api/discover?host=${encodeURIComponent(c.host)}`).catch(() => null);
  const h = (r?.data.hosts as Array<{ state: string; id: string }> | undefined)?.find((x) => !x.id || x.id === c.mac) ?? (r?.data.hosts as Array<{ state: string }> | undefined)?.[0];
  S.presence[c.mac] = !h ? 'absent' : h.state === 'ready' ? 'ready' : 'standby';
  render();
  if (h) noteRunningTitle(c.mac, runningTitleOf(h));
}

/**
 * Which game the console is running, asked again while a game is on (every half minute): the page switches to the profile
 * saved for it (tester.ts, game-profile.ts). The same direct question as probe, without touching what the card shows.
 * Needs a real PS5 to confirm that it answers it during a stream.
 */
async function checkTitle(c: ConsoleInfo): Promise<void> {
  const r = await api('GET', `/api/discover?host=${encodeURIComponent(c.host)}`).catch(() => null);
  const h = (r?.data.hosts as Array<{ id: string }> | undefined)?.find((x) => !x.id || x.id === c.mac);
  if (h) noteRunningTitle(c.mac, runningTitleOf(h));
}
setInterval(() => {
  const c = selectedConsole();
  if (c && S.link.state === 'ready' && !document.hidden) void checkTitle(c);
}, 30_000);

async function load(): Promise<void> {
  const r = await api('GET', '/api/consoles').catch(() => null);
  S.apiOk = !!r?.ok;
  S.login = needsLogin(r);
  S.lastApi = r;
  S.consoles = (r?.data.consoles ?? []) as ConsoleInfo[];
  S.owner = r?.data.owner === true;
  if (!S.consoles.some((c) => c.mac === S.selected)) S.selected = S.consoles[0]?.mac ?? '';
  const n = await api('GET', '/api/network').catch(() => null);
  S.interfaces = (n?.data.interfaces ?? []) as Array<{ address: string; netmask: string }>;
  render();
  await Promise.all(S.consoles.map(probe));
  autoConnect();
}

// "Open the page and it connects" (settings, General): once per page load, only when asked for, only from the PS5 page, and only
// when the one button says "Connect" or "Wake and connect" (so never over a stream, never without a registered console).
let autoTried = false;
function autoConnect(): void {
  if (autoTried) return;
  autoTried = true;
  if (saved('gtp.autoconnect') !== '1') return;
  // The address names the view (#settings/keys too, not only #settings): parseHash knows them all.
  const place = parseHash(location.hash);
  if ((place && place.view !== 'ps5') || new URLSearchParams(location.search).has('mode')) return;
  if (S.link.state !== 'idle') return;
  const c = cta();
  if (c.disabled || !c.kind || c.kind !== 'primary') return;
  if (c.label === t('Connect') || c.label === t('Wake and connect')) void c.run();
}

// ------------------------------------------------------------------ the one button

type Cta = { label: string; note: string; disabled?: boolean; kind?: 'primary' | 'quiet'; run: () => void | Promise<void> };

function cta(): Cta {
  const c = selectedConsole();
  if (S.login) return { label: t('Log in to play'), note: '', disabled: true, run: () => {} };
  if (!S.apiOk) return { label: t('Cannot reach the bridge'), note: whyNoApi(S.lastApi), disabled: true, run: () => {} };
  if (!c) return { label: t('Register a console'), note: t('You only do this once. You need the "Link Device" screen on the console and its 8-digit code.'), run: openAdd };
  const p = S.presence[c.mac] ?? 'checking';
  if (sessionActive(S.link.state) || S.link.state === 'connecting') {
    return { label: t('Disconnect'), note: S.link.state === 'resuming' ? t('Reconnecting…') : S.link.state === 'connecting' ? t('Connecting…') : t('Connected'), kind: 'quiet', run: () => $<HTMLButtonElement>('bridgeDisconnect').click() };
  }
  if (p === 'checking') return { label: t('Looking for the console…'), note: '', disabled: true, run: () => {} };
  if (p === 'absent') return { label: t('Search again'), note: t('The PS5 does not answer at that address. Check that it is on and on the same network.'), kind: 'quiet', run: () => probe(c) };
  const connect = (): void => {
    S.liveMac = c.mac;
    setConsoleMac(c.mac);
    $<HTMLButtonElement>('bridgeConnect').click();
  };
  // In rest mode the bridge wakes the console itself when the connection starts (src/console/wake.ts), so away from
  // home too it is one press: it wakes it, waits until it answers, and connects.
  if (p === 'standby') {
    return {
      label: t('Wake and connect'), kind: 'primary',
      note: t('The PS5 is in rest mode. Pressing this wakes it and then connects. It takes a moment to turn on. "Enable Turning On PS5 from Network" must be on in the PS5 settings.'),
      run: connect,
    };
  }
  // No separate "check" step: connecting is the check, and a session request that is not followed up keeps the console
  // "in use" for half a minute (measured on a real PS5).
  return {
    label: t('Connect'), kind: 'primary',
    note: t('Shows the PS5 screen. Click the screen and the keyboard and mouse go to the PS5 (Esc lets go).'),
    run: connect,
  };
}

// ------------------------------------------------------------------ rendering

/** `text` is a sentence for t(). */
const PRESENCE: Record<Presence | 'playing', { text: string; kind: string }> = {
  checking: { text: N_('Checking'), kind: 'wait' },
  ready: { text: N_('On'), kind: 'on' },
  standby: { text: N_('Rest mode'), kind: 'idle' },
  absent: { text: N_('No answer'), kind: 'off' },
  playing: { text: N_('Playing'), kind: 'on' },
};
/** What a console's card says now: its answer to the last look, or "Playing" while the stream started for it runs. */
const presenceOf = (c: ConsoleInfo): { text: string; kind: string } =>
  PRESENCE[presenceShown(S.presence[c.mac], sessionActive(S.link.state) && c.mac === (S.liveMac || selectedConsole()?.mac))];

/** The zones of a route, for t(). */
const ZONE_NAMES: Record<Zone, string> = { home: N_('At home'), away: N_('Outside'), cloud: N_('Internet') };

function renderConsoles(): void {
  const box = $<HTMLElement>('ps5Consoles');
  box.textContent = '';
  if (S.login) return; // behind the login window: no "not connected" for something that only waits for a password
  if (S.consoles.length === 0) {
    const empty = el('div', 'empty');
    empty.append(
      el('strong', '', S.apiOk ? t('No PS5 registered') : t('Not connected to the bridge')),
      el('span', '', S.apiOk ? t('Register it once with the button below.') : t('The console list cannot be loaded from this address.')),
    );
    box.append(empty);
    return;
  }
  for (const c of S.consoles) {
    const p = presenceOf(c);
    const b = el('button', 'console');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(c.mac === (selectedConsole()?.mac ?? '')));
    const top = el('span', 'console-top');
    top.append(el('span', 'console-name', c.nickname || 'PS5'), el('span', `chip ${p.kind}`, t(p.text)));
    const meta = el('span', 'console-meta');
    meta.append(el('span', '', `${consoleKind(c.target)} · ${c.host}`));
    b.title = c.verifiedAt ? t('✔ Registration confirmed') : t('Registered only'); // of use when something is wrong, not every day
    b.append(top, meta);
    b.addEventListener('click', () => {
      S.selected = c.mac;
      S.message = '';
      render();
    });
    box.append(b);
    if (c.mac === (selectedConsole()?.mac ?? '')) {
      const row = profileRow(c);
      if (row) box.append(row);
    }
  }
}

const profileName = (p: PsnProfile): string => p.label || (p.hint ? t('Account ending in {hint}', { hint: p.hint }) : t('Unnamed account'));

/**
 * Which PSN account this person plays as on the console, when it is registered for more than one. The bridge logs in
 * as that one at the next connection; a stream that is running stays as it is.
 */
function profileRow(c: ConsoleInfo): HTMLElement | null {
  const profiles = c.profiles ?? [];
  if (profiles.length < 2) return null;
  const current = profiles.find((p) => p.id === c.profile) ?? profiles[0]!;
  const row = el('div', 'console-profile');
  const renaming = S.renaming === `${c.mac}/${current.id}`;
  if (renaming) {
    const input = el('input');
    input.type = 'text';
    input.maxLength = 40;
    input.value = current.label;
    input.setAttribute('aria-label', t('Name of this PSN account'));
    const saveName = async (): Promise<void> => {
      const r = await api('POST', '/api/consoles/profile-label', { mac: c.mac, profile: current.id, label: input.value }).catch(() => null);
      S.renaming = '';
      if (r?.ok) {
        c.profiles = r.data.profiles as PsnProfile[];
        S.message = '';
      } else {
        S.message = t('The name could not be saved.');
        S.messageKind = 'err';
      }
      render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void saveName();
      if (e.key === 'Escape') {
        S.renaming = '';
        render();
      }
    });
    const ok = el('button', 'btn small', t('Save'));
    ok.type = 'button';
    ok.addEventListener('click', () => void saveName());
    row.append(input, ok);
    queueMicrotask(() => input.focus());
    return row;
  }
  const label = el('label', 'inline');
  const select = el('select');
  for (const p of profiles) {
    const o = el('option', '', profileName(p));
    o.value = p.id;
    o.selected = p.id === current.id;
    select.append(o);
  }
  // The account is fixed when a connection starts, so it is not offered while one is running.
  select.disabled = sessionActive(S.link.state) || S.link.state === 'connecting';
  select.addEventListener('change', async () => {
    const wanted = profiles.find((p) => p.id === select.value);
    if (!wanted) return;
    const r = await api('POST', '/api/consoles/profile', { mac: c.mac, profile: wanted.id }).catch(() => null);
    if (r?.ok) {
      c.profile = wanted.id;
      const name = profileName(wanted);
      S.message = t('You now play as {name}. It applies from the next connection.', { name });
      S.messageKind = 'ok';
    } else {
      S.message = t('The PSN account could not be changed.');
      S.messageKind = 'err';
    }
    render();
  });
  label.append(el('span', '', t('Play as')), select);
  row.append(label);
  if (S.owner) {
    const rename = el('button', 'btn ghost small', t('Rename'));
    rename.type = 'button';
    rename.addEventListener('click', () => {
      S.renaming = `${c.mac}/${current.id}`;
      render();
    });
    row.append(rename);
  }
  return row;
}

function renderSteps(): void {
  const c = selectedConsole();
  const states = setupSteps({ apiOk: S.apiOk, hasConsole: !!c, presence: c ? S.presence[c.mac] : undefined, linkState: S.link.state });
  const label: Record<SetupStep, string> = { bridge: t('Bridge'), discovery: t('Console discovery'), register: t('Register'), connect: t('Connect'), picture: t('Picture and input') };
  const steps: Array<[string, StepState]> = states.map(([key, state]) => [label[key], state]);
  const ol = $<HTMLElement>('ps5Steps');
  ol.textContent = '';
  // Once a stream has worked in this browser the steps are left out, and they come back when something is wrong (stepsView).
  // Before that, once everything stands, five dots are noise: one line says so.
  const view = S.login ? 'hidden' : stepsView({ steps: states, connectedBefore: saved(CONNECTED_KEY) === '1', failed: closedWithError(S.link.state, S.link.detail) });
  ol.hidden = view === 'hidden';
  const allDone = view === 'done';
  ol.classList.toggle('steps-done', allDone);
  if (view === 'hidden') return;
  if (allDone) {
    const li = el('li', 'steps-ok');
    li.append(el('span', 'dot', '✔'), el('span', 'lab', t('Setup complete')));
    ol.append(li);
    return;
  }
  for (const [name, state] of steps) {
    const li = el('li');
    li.dataset.state = state;
    li.append(el('span', 'dot', state === 'done' ? '✔' : state === 'dev' ? '…' : ''), el('span', 'lab', name));
    ol.append(li);
  }
}

function renderCta(): void {
  const c = cta();
  const b = $<HTMLButtonElement>('ps5Cta');
  b.textContent = S.busy ? t('Checking…') : c.label;
  b.disabled = !!c.disabled || S.busy;
  b.className = `btn ${c.kind ?? 'primary'}`;
  b.onclick = () => void c.run();
  // The same button, big, in the middle of the picture: before the stream there is one thing to do and it is there.
  const big = $<HTMLButtonElement>('ps5Cta2');
  const connecting = S.link.state === 'connecting';
  const streaming = sessionActive(S.link.state) || connecting;
  // Playing: the box it is in is fading into the picture (showOverlay) and keeps "Cancel", which ends the stream all the same.
  if (!sessionActive(S.link.state)) {
    const again = c.label === t('Connect') ? { ended: t('Connect again'), closed: t('Reconnect') }[stageState() as string] : undefined;
    big.textContent = S.busy ? t('Checking…') : connecting ? t('Cancel') : again ?? c.label;
    big.disabled = !!c.disabled || S.busy;
    big.className = `btn ${c.kind ?? 'primary'} big`;
    big.onclick = () => void c.run();
  }
  // Before the stream the big button in the picture is the one to press; this one is for ending it.
  b.hidden = !streaming;
  $<HTMLElement>('ps5CtaNote').hidden = !streaming;
  $<HTMLElement>('ps5CtaNote').textContent = c.note;
  // Why the last stream ended, when it was something wrong, stays in the card too: the hero over the picture has a few
  // lines on a phone, and what to change on the PS5 to let it wake (the bridge says where the settings are) is longer.
  const failure = closedWithError(S.link.state, S.link.detail) ? describeClosed(S.link.detail) : '';
  const m = $<HTMLElement>('ps5Msg');
  m.textContent = S.message || failure;
  m.dataset.kind = S.message ? S.messageKind : 'err';
  m.hidden = !(S.message || failure);
}

/** One route as nodes joined by links. `step` decides what the links say and how they are coloured. */
export function drawRoute(box: HTMLElement, path: RoutePath, step: StepId, vertical = false): void {
  box.textContent = '';
  box.classList.add('route');
  box.classList.toggle('vertical', vertical);
  const st = path.steps[step];
  path.nodes.forEach((n, i) => {
    const d = el('div', `node${n.ps5 ? ' ps5' : ''}`);
    d.dataset.zone = n.zone;
    d.append(el('span', 'zone', t(ZONE_NAMES[n.zone])), el('span', 'ttl', t(n.title)), el('span', 'sub', t(n.sub)));
    box.append(d);
    if (i < path.nodes.length - 1) {
      const l = el('div', 'link');
      l.dataset.v = st.v;
      const label = st.labels[i];
      l.append(el('span', 'lab', label ? t(label) : ''), el('span', 'wire'), el('span', 'mark', VERDICTS[st.v].symbol));
      box.append(l);
    }
  });
}

function currentGuess(): { id: PathId; reason: string } {
  return detectRoute({ pageHost: location.hostname, ...(selectedConsole()?.host ? { consoleHost: selectedConsole()!.host } : {}), interfaces: S.interfaces });
}

function renderRouteCard(): void {
  const g = currentGuess();
  const path = pathById(g.id);
  $<HTMLElement>('routeName').textContent = t(path.name);
  $<HTMLElement>('factRouteText').textContent = t(ZONE_NAMES[path.nodes[0]!.zone]);
  $<HTMLElement>('routeReason').textContent = t('{reason} (this is a guess)', { reason: g.reason });
  drawRoute($<HTMLElement>('routeDiagram'), path, 'session', true); // the card is narrow: top to bottom
  $<HTMLElement>('routeStatus').textContent = t(path.status);
}

/**
 * The box over the picture goes when the stream is ready: it fades into the picture once the first frame is there, and not
 * before it has said "Connecting" for a moment (overlayMayFade). While it waits it keeps saying what it said.
 */
const fade = { connectingAt: 0, readyAt: 0, frames: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined };
function showOverlay(show: boolean): void {
  const overlay = $<HTMLElement>('ps5Overlay');
  if (show) {
    clearTimeout(fade.timer);
    fade.timer = undefined;
    delete overlay.dataset.leaving;
    overlay.hidden = false;
    return;
  }
  if (overlay.hidden || fade.timer !== undefined) return;
  const step = (): void => {
    if (!overlayMayFade({ shownAt: fade.connectingAt, readyAt: fade.readyAt, now: performance.now(), framed: stage.frames > fade.frames })) {
      fade.timer = setTimeout(step, 50);
      return;
    }
    overlay.dataset.leaving = 'true';
    fade.timer = setTimeout(() => {
      overlay.hidden = true;
      delete overlay.dataset.leaving;
      fade.timer = undefined;
    }, OVERLAY_FADE_MS);
  };
  step();
}

/** How the last session went, while the box says that it ended (null: none was played, or a new one is starting). */
let played: PlayedSession | null = null;
const tally = new SessionTally();

/**
 * What the box over the picture is showing. A session the person ended is not a failure: it says how it went, calmly
 * ("ended"); one that broke off keeps the warning and the reason ("closed"). Cancelled before it played: the start again.
 */
function stageState(): 'connecting' | 'ended' | 'closed' | 'idle' {
  if (S.link.state === 'connecting') return 'connecting';
  if (S.link.state !== 'closed') return 'idle';
  if (S.link.detail !== 'disconnected') return 'closed';
  return played ? 'ended' : 'idle';
}

/** What the middle of the picture says before the stream, while it starts, and after it ends. */
function renderStage(): void {
  const live = sessionActive(S.link.state);
  showOverlay(!live);
  if (live) return; // it is going, or gone: it keeps the words it had
  const overlay = $<HTMLElement>('ps5Overlay');
  const c = selectedConsole();
  const state = stageState();
  overlay.dataset.state = state;
  const presence = c && !S.login ? presenceOf(c) : null;
  $<HTMLElement>('heroTitle').textContent = S.login ? 'PS5' : !S.apiOk ? t('Not connected to the server') : !c ? t('Register your PS5') : state === 'connecting' ? t('Connecting to {name}', { name: c.nickname || 'PS5' }) : state === 'closed' ? t('The connection has ended') : state === 'ended' ? t('Session ended') : c.nickname || 'PS5';
  const sub = $<HTMLElement>('heroSub');
  // The dot before "On" or "Rest mode" (app.css); a sentence about a connection has none.
  if (state === 'idle' && presence) sub.dataset.kind = presence.kind;
  else delete sub.dataset.kind;
  sub.textContent =
    state === 'connecting' ? (S.link.detail.startsWith('connecting: ') ? S.link.detail.slice(12) : t('Please wait…'))
    : state === 'closed' ? describeClosed(S.link.detail, S.link.holder)
    : state === 'ended' && played ? sessionSummary(played)
    : c && presence ? `${t(presence.text)} · ${consoleKind(c.target)}`
    : '';
  $<HTMLElement>('heroNote').textContent = state === 'idle' ? cta().note : state === 'connecting' ? t('If it is in rest mode, waking it takes 10 to 20 seconds.') : '';
  // A badge only when it says something: that the stream goes through gtp-core. "Real PS5" on every page said nothing.
  // What it will start with is worth saying once there is a console to start.
  $<HTMLElement>('heroFacts').hidden = !c || S.login || !S.apiOk;
  const badge = $<HTMLElement>('ps5Badge');
  badge.hidden = S.link.name !== 'core';
  badge.textContent = badge.hidden ? '' : 'gtp-core';
}

function render(): void {
  // While it plays the card shows only what is of use then (app.css): the console in use, who plays, Disconnect.
  $<HTMLElement>('sideTabConsole').dataset.live = String(S.link.state === 'ready');
  renderConsoles();
  renderSteps();
  renderCta();
  renderRouteCard();
  renderStage();
}

// ------------------------------------------------------------------ the full map of routes

const EX = { path: 'bridge' as PathId, step: 'session' as StepId };

export function renderExplorer(): void {
  const root = $<HTMLElement>('routeExplorer');
  root.textContent = '';
  const layout = el('div', 'explorer');
  const picker = el('nav', 'picker');
  picker.setAttribute('aria-label', t('Connection routes'));
  for (const p of PATHS) {
    const b = el('button');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(p.id === EX.path));
    b.append(el('span', 'tag', t(p.tag)), el('span', 'name', t(p.name)), el('small', '', t(p.sub)));
    b.addEventListener('click', () => {
      EX.path = p.id;
      renderExplorer();
    });
    picker.append(b);
  }
  const main = el('div', 'explorer-main');
  const tabs = el('div', 'tabs');
  for (const s of STEPS) {
    const b = el('button', '', t(s.title));
    b.type = 'button';
    b.setAttribute('aria-pressed', String(s.id === EX.step));
    b.addEventListener('click', () => {
      EX.step = s.id;
      renderExplorer();
    });
    tabs.append(b);
  }
  const path = pathById(EX.path);
  const st = path.steps[EX.step];
  const diagram = el('div');
  drawRoute(diagram, path, EX.step);
  const verdict = el('div', 'verdict');
  const pill = el('span', 'pill', `${VERDICTS[st.v].symbol} ${t(VERDICTS[st.v].title)}`);
  pill.dataset.v = st.v;
  verdict.append(pill, el('span', 'proto', t(st.proto)));
  const facts = el('div', 'facts');
  for (const [heading, text] of [[t('What it needs'), path.needs], [t('Watch out'), path.watch], [t('Status in this project'), path.status]] as const) {
    const d = el('div');
    d.append(el('h3', '', heading), el('p', '', t(text)));
    facts.append(d);
  }
  main.append(tabs, diagram, verdict, el('p', 'note', t(st.note)), facts, matrix());
  layout.append(picker, main);
  root.append(layout);
}

function matrix(): HTMLElement {
  const wrap = el('div', 'matrixwrap');
  const table = el('table');
  const head = el('tr');
  head.append(el('th'));
  for (const s of STEPS) head.append(el('th', '', t(s.title)));
  table.append(head);
  for (const p of PATHS) {
    const tr = el('tr');
    const rh = el('th', 'rowh', t(p.name));
    rh.scope = 'row';
    tr.append(rh);
    for (const s of STEPS) {
      const v = p.steps[s.id].v;
      const td = el('td');
      const b = el('button', '', `${VERDICTS[v].symbol} ${t(VERDICTS[v].short)}`);
      b.type = 'button';
      b.dataset.v = v;
      b.title = `${t(p.name)} · ${t(s.title)}: ${t(VERDICTS[v].title)}`;
      if (p.id === EX.path && s.id === EX.step) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => {
        EX.path = p.id;
        EX.step = s.id;
        renderExplorer();
      });
      td.append(b);
      tr.append(td);
    }
    table.append(tr);
  }
  wrap.append(table);
  const legend = el('div', 'legend');
  for (const v of Object.values(VERDICTS)) legend.append(el('span', '', `${v.symbol} ${t(v.title)}`));
  wrap.append(legend);
  return wrap;
}

// ------------------------------------------------------------------ wiring

{
  const box = $<HTMLInputElement>('autoConnect');
  box.checked = saved('gtp.autoconnect') === '1';
  box.addEventListener('change', () => save('gtp.autoconnect', box.checked ? '1' : '0'));
}
$<HTMLButtonElement>('ps5Refresh').addEventListener('click', () => void load());
/** Opens the registration, and looks for the console at once: the first step is picking it from what was found. */
export function openAdd(): void {
  const dialog = $<HTMLDialogElement>('addDialog');
  if (dialog.open) return;
  dialog.showModal();
  $<HTMLButtonElement>('regScan').click();
}
$<HTMLButtonElement>('addConsole').addEventListener('click', openAdd);
for (const id of ['addClose', 'addClose2']) $<HTMLButtonElement>(id).addEventListener('click', () => $<HTMLDialogElement>('addDialog').close());
$<HTMLButtonElement>('routeMore').addEventListener('click', () => {
  EX.path = currentGuess().id;
  renderExplorer();
  $<HTMLDialogElement>('routeDialog').showModal();
});
$<HTMLButtonElement>('routeClose').addEventListener('click', () => $<HTMLDialogElement>('routeDialog').close());
document.addEventListener('gtp:link', (e) => {
  const d = (e as CustomEvent<{ state: string; detail: string; link: string; holder?: Holder | null }>).detail;
  const was = S.link.state;
  if (d.state === 'connecting' && S.link.state !== 'connecting') Object.assign(fade, { connectingAt: performance.now(), frames: stage.frames });
  if (d.state === 'ready' && S.link.state !== 'ready') fade.readyAt = performance.now();
  if (d.state === 'connecting') {
    played = null;
    tally.clear(); // cancelled before it plays, it must not tell of the session before
  }
  if (d.state === 'ready' && !sessionActive(S.link.state)) tally.start(performance.now());
  if (d.state === 'closed' && S.link.state !== 'closed') played = tally.end(performance.now());
  S.link = { state: d.state, detail: d.detail, name: d.link, holder: d.holder ?? null };
  if (d.state === 'ready') {
    // A stream works in this browser: the setup steps can go (stepsView). And the console is on now, whatever the look
    // before the stream said ("rest mode" before it was woken), so after the stream its card says "On".
    save(CONNECTED_KEY, '1');
    const mac = S.liveMac || selectedConsole()?.mac;
    if (mac) S.presence[mac] = 'ready';
  }
  render();
  // Connected: which game is on now (the console may have been woken, or the game changed since the page asked).
  const c = selectedConsole();
  if (c && d.state === 'ready' && was !== 'ready') void checkTitle(c);
});
document.addEventListener('gtp:stats', (e) => {
  const d = (e as CustomEvent<{ fps: number; hitchesTotal: number }>).detail;
  tally.sample(d.fps, d.hitchesTotal);
});
document.addEventListener('gtp:consoles', () => {
  void load();
  // After a successful registration the form has said so; give the person a moment to read it, then close it.
  if ($<HTMLDialogElement>('addDialog').open && $<HTMLElement>('regMsg').dataset.kind === 'ok') setTimeout(() => $<HTMLDialogElement>('addDialog').close(), 1600);
});
document.addEventListener('gtp:open-add', openAdd);
document.addEventListener('gtp:open-routes', () => {
  renderExplorer();
  $<HTMLDialogElement>('routeDialog').showModal();
});

// The words on this page are drawn from the state each time, so drawing again is all it takes (and the map of routes, if it is open).
onLang(() => {
  render();
  if ($<HTMLDialogElement>('routeDialog').open) renderExplorer();
});

paintHomeHint($<HTMLElement>('homeHint'));
render();
void load();
