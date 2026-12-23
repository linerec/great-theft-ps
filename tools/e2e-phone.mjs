// SPDX-License-Identifier: AGPL-3.0-only
//
// Does the page fit a phone? Headless Chrome at a phone's size (touch, a finger for a pointer), against the bridge with a
// pretend console, driven over the DevTools protocol: `npm run e2e` cannot be given a size or a finger from inside the page.
// It walks the PS5 view (before connecting, connected with the bar and "More" and a panel open, the touch pad) and every
// pane of Settings and its search, and on each screen measures what a person would trip over: the page scrolling sideways,
// something sticking out of the screen or of its card, a word cut off, a thing to press smaller than a finger, buttons of
// the touch pad lying on one another. Needs Chrome or Edge; run with `node tools/e2e-phone.mjs` (about a minute).
//
// Only what can be measured is checked: that it also looks right was seen by eye in pictures (docs/player.md).

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FakeLink } from '../test/support/fake-link.ts';
import { startBridge } from '../src/bridge/server.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { SettingsStore } from '../src/bridge/settings-store.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));
if (!chrome) {
  console.error('No Chrome/Edge found. Set CHROME to its path.');
  process.exit(2);
}

// The smallest a thing to press may be. The aim is 40 px; eight buttons share the bar over a 326 px picture at 39 each.
const FINGER = 38;
// Two phones: a current iPhone's width in English, a narrow Android's in Korean (the words differ in length).
const PHONES = [
  { width: 390, height: 844, lang: 'en' },
  { width: 360, height: 740, lang: 'ko' },
];

const dir = mkdtempSync(path.join(tmpdir(), 'gtp-e2e-phone-'));
const store = new ConsoleStore(path.join(dir, 'consoles.json'));
store.merge({
  version: 1,
  consoles: [
    { mac: '0123456789ab', nickname: 'Living room PS5', target: 'ps5-1', host: '192.168.1.20', registeredAt: new Date().toISOString(), rpKey: '00112233445566778899aabbccddeeff', registKey: '61626364656667680000000000000000', accountId: 'AgEAAAAAAAA=', accountLabel: 'Dad' },
    // A second account with no name: its place in the list ("Account ending in …") is the longest thing in the card.
    { mac: '0123456789ab', nickname: 'Living room PS5', target: 'ps5-1', host: '192.168.1.20', registeredAt: new Date().toISOString(), rpKey: '00112233445566778899aabbccddeeff', registKey: '62626262626262620000000000000000', accountId: 'Fc1bBwAAAAA=' },
  ],
});
const bridge = await startBridge({
  host: '127.0.0.1',
  port: 0,
  root,
  store,
  settings: new SettingsStore(path.join(dir, 'settings')),
  api: { discover: async () => ({ hosts: [{ address: '192.168.1.20', state: 'ready', statusCode: 200, hostId: '0123456789AB', hostName: 'Living room PS5', hostType: 'PS5', isPs5: true, target: 'ps5-1' }] }) },
  createLink: () => new FakeLink(),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profileDir = mkdtempSync(path.join(tmpdir(), 'gtp-e2e-phone-chrome-'));
// Port 0: Chrome picks a free one and writes it into its profile.
const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });

// What is wrong on the screen as it is now, measured in the page.
const AUDIT = `(() => {
  const vw = innerWidth;
  const seen = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false; } return true; };
  const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '') + ' "' + (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 24) + '"';
  // Inside something that scrolls sideways on purpose (a table in a dialog), being past its edge is not being cut off.
  const scrolls = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if ((o === 'auto' || o === 'scroll') && p.scrollWidth > p.clientWidth) return true; } return false; };
  const out = { sideways: document.documentElement.scrollWidth - vw, outside: [], small: [], cut: [], overlap: [] };
  for (const el of document.querySelectorAll('main *, header *, nav *')) {
    if (!seen(el) || el.closest('.hero-art')) continue; // the drawing behind the cover runs out of it on purpose, and is cut at its edge
    const r = el.getBoundingClientRect();
    if ((r.right > vw + 1 || r.left < -1) && !scrolls(el)) out.outside.push(name(el) + ' is past the edge of the screen');
    const box = el.parentElement && el.parentElement.closest('.card, .settings-body, .panel, .hud-more, .hud-bar, .tc-panel');
    if (box && !scrolls(el)) { const b = box.getBoundingClientRect(); if (r.right > b.right + 1 || r.left < b.left - 1) out.outside.push(name(el) + ' sticks out of its box'); }
    // A link inside a sentence is as high as its line; a check box or a switch is pressed through its label.
    const pressed = el.matches('button, a[href], input, select, textarea, summary, [role=tab], .tc') && !(el.matches('a') && el.parentElement.matches('p, span, li'));
    if (pressed) { const t = (el.matches('input[type=checkbox], input[type=radio]') ? el.closest('label') || el : el).getBoundingClientRect(); if (t.height < ${FINGER + 1.5} || t.width < ${FINGER}) out.small.push(name(el) + ' ' + Math.round(t.width) + 'x' + Math.round(t.height)); }
    const s = getComputedStyle(el);
    if ((s.overflowX === 'hidden' || s.textOverflow === 'ellipsis') && el.scrollWidth > el.clientWidth + 1 && el.children.length === 0) out.cut.push(name(el));
  }
  const pad = [...document.querySelectorAll('.touch-layer :is(.tc, .tc-menu)')].filter(seen);
  for (let i = 0; i < pad.length; i++) for (let j = i + 1; j < pad.length; j++) { const a = pad[i].getBoundingClientRect(), b = pad[j].getBoundingClientRect(); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.overlap.push(name(pad[i]) + ' on ' + name(pad[j])); }
  return out;
})()`;

// The faint rings of the touch pad (where the stick and the look area are): on the screen, on their own side, on no button,
// and never taking a finger. And the first time the pad comes up, the words in them.
const GHOSTS = `(() => {
  const layer = document.getElementById('touchLayer'), w = layer.clientWidth;
  const rings = [...document.querySelectorAll('.tc-ghost')].filter((g) => !g.hidden);
  const buttons = [...document.querySelectorAll('.touch-layer :is(.tc, .tc-menu)')].map((b) => b.getBoundingClientRect());
  const wrong = [];
  for (const g of rings) {
    const r = g.getBoundingClientRect();
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) wrong.push(g.className + ' is off the screen');
    const move = g.classList.contains('tc-ghost-move');
    if (move ? r.right > w * 0.45 : r.left < w * 0.45) wrong.push(g.className + ' is on the wrong side');
    if (buttons.some((b) => r.left < b.right - 1 && b.left < r.right - 1 && r.top < b.bottom - 1 && b.top < r.bottom - 1)) wrong.push(g.className + ' lies on a button');
    if (getComputedStyle(g).pointerEvents !== 'none') wrong.push(g.className + ' takes the finger');
  }
  return { rings: rings.length, coaching: layer.classList.contains('coaching'), words: [...document.querySelectorAll('.tc-coach')].map((c) => c.textContent), wrong };
})()`;

let failed = false;
const say = (ok, name, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

try {
  let port = 0;
  for (let i = 0; i < 80 && !port; i++) {
    await sleep(250);
    try {
      port = Number(readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {
      /* not written yet */
    }
  }
  if (!port) throw new Error('Chrome did not say where its DevTools are');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) waiting.get(m.id)?.(m);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  const page = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await page(expression)) return true;
    return false;
  };
  await send('Page.enable');

  // The smallest and the largest buttons that can be chosen fit as the usual ones do: whole, no smaller than a finger, none on
  // another or on a ring, and no higher up than their screen. Then back to the usual size.
  const everySize = async (where) => {
    for (const i of [0, 2, 1]) {
      await page(`document.querySelectorAll('.tc-panel .seg button')[${i}].click()`);
      if (i === 1) continue;
      const a = await page(AUDIT), g = await page(GHOSTS);
      const off = await page(`[...document.querySelectorAll('.touch-layer :is(.tc, .tc-menu)')].filter((b) => { const r = b.getBoundingClientRect(); return r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight; }).map((b) => b.dataset.c ?? 'the menu')`);
      const wrong = [...a.overlap, ...a.small.filter((s) => /\.tc/.test(s)), ...g.wrong, ...off.map((c) => `${c} is off the screen`)];
      say(wrong.length === 0, `${where}: the ${i === 0 ? 'small' : 'large'} buttons of the touch pad fit`, wrong.slice(0, 5).join('; '));
    }
  };
  for (const phone of PHONES) {
    const at = `${phone.width}x${phone.height} ${phone.lang}`;
    const open = async (touchPad) => {
      await send('Page.navigate', { url: `${bridge.url}?lang=${phone.lang}` });
      await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
      // A phone gets the touch pad over the picture by default; with it off (a controller is paired) it gets the bar.
      await page(`localStorage.setItem('gtp.touch', '${touchPad ? 1 : 0}')`);
      await send('Page.navigate', { url: `${bridge.url}?lang=${phone.lang}` });
      await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
      await sleep(300);
    };
    const fits = async (screen) => {
      const a = await page(AUDIT);
      const wrong = [a.sideways > 0 ? `the page scrolls sideways by ${a.sideways} px` : '', ...a.outside, ...a.cut.map((c) => `${c} is cut off`), ...a.small.map((s) => `${s} is too small to press`), ...a.overlap].filter(Boolean);
      say(wrong.length === 0, `${at}: ${screen}`, [...new Set(wrong)].slice(0, 6).join('; '));
    };
    const click = (elementId) => page(`document.getElementById('${elementId}').click()`);
    const poke = () => page(`document.getElementById('ps5Stage').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 60, clientY: 120 }))`);
    // Is every one of these on the picture, whole? (What is over the picture is cut at its edges.)
    const onPicture = (selector) =>
      page(`(() => { const h = document.getElementById('hud').getBoundingClientRect(); const all = [...document.querySelectorAll('${selector}')]; return all.length > 0 && all.every((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.left >= h.left - 1 && r.right <= h.right + 1 && r.top >= h.top - 1 && r.bottom <= h.bottom + 1; }); })()`);

    await send('Emulation.setDeviceMetricsOverride', { width: phone.width, height: phone.height, deviceScaleFactor: 2, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await open(false);
    say(await page(`matchMedia('(pointer: coarse)').matches && innerWidth === ${phone.width}`), `${at}: the browser is a phone (a finger, this width)`);
    // What is for a keyboard and a mouse is not shown to a finger, before connecting too; one card about touch is instead.
    const keyboardOnly = await page(`(() => { const shown = (el) => !!el && el.getBoundingClientRect().height > 0; return { guide: shown(document.getElementById('keyGuide')), kgH: getComputedStyle(document.getElementById('ps5Stage')).getPropertyValue('--kg-h').trim(), feel: shown(document.querySelector('.feel-card')), touch: shown(document.getElementById('touchCard')), home: shown(document.getElementById('homeHint')) }; })()`);
    say(!keyboardOnly.guide && keyboardOnly.kgH === '0px' && !keyboardOnly.feel && keyboardOnly.touch && keyboardOnly.home, `${at}: no key guide and no mouse feel card before connecting, the touch card with the home screen hint instead`, JSON.stringify(keyboardOnly));
    await fits('the PS5 view before connecting');
    for (const tab of ['sideTabOpts', 'sideTabRoute', 'sideTabConsole']) {
      await page(`document.querySelector('[role=tab][aria-controls=${tab}]').click()`);
      await fits(`the PS5 card, ${tab}`);
    }
    // A stream that ended with a long reason (what to change on the PS5 so that it wakes): the button stays on the picture,
    // and the whole reason is in the card.
    const reason = 'Living room PS5 did not wake up after 60 s. On the PS5, go to Settings → System → Power Saving → Features Available in Rest Mode and turn on "Stay Connected to the Internet" and "Enable Turning On PS5 from Network". Also check that the computer with the bridge is on the same network as the PS5.';
    const ended = await page(`(() => { document.dispatchEvent(new CustomEvent('gtp:link', { detail: { state: 'closed', detail: ${JSON.stringify(reason)}, link: 'ps5' } })); const b = document.getElementById('ps5Cta2').getBoundingClientRect(), s = document.getElementById('ps5Stage').getBoundingClientRect(), m = document.getElementById('ps5Msg'); return { inside: b.top >= s.top && b.bottom <= s.bottom, card: !m.hidden && m.textContent === ${JSON.stringify(reason)} }; })()`);
    say(ended.inside && ended.card, `${at}: after a long reason for the end, the button is still on the picture and the reason is whole in the card`, JSON.stringify(ended));

    await click('ps5Cta2');
    // The box over the picture stays until the first frame is shown (or 3 s), and the bar is out of sight until it has
    // gone (app.css): the pretend console may send its first frame only when poked.
    await poke();
    say(await until(`!document.getElementById('hud').hidden && document.getElementById('ps5Overlay').hidden`, 10000), `${at}: connected, the box over the picture has gone and the bar is up`);
    await fits('connected, with the bar over the picture');
    say(await onPicture('#hudBar .hb'), `${at}: all eight buttons of the bar are on the picture`);
    await click('hudMore');
    await fits('"More" open');
    say(await onPicture('#hudMoreMenu .hm'), `${at}: all four items of "More" are on the picture`);
    await click('hudMore');
    await click('hudStats');
    // The panel rises in (150 ms); on a busy machine that can take longer than any fixed wait.
    await until(`!document.getElementById('statsPanel').hidden && document.getElementById('statsPanel').getAnimations({ subtree: true }).every((a) => a.playState !== 'running')`, 3000);
    await fits('the status panel open');
    const panel = await page(`(() => { const p = document.getElementById('statsPanel').getBoundingClientRect(), h = document.getElementById('hud').getBoundingClientRect(); return { height: Math.round(p.height), inside: p.top >= h.top - 1 && p.bottom <= h.bottom + 1 && p.left >= h.left - 1 && p.right <= h.right + 1, close: !!document.elementFromPoint(p.right - 30, p.top + 28)?.closest('[data-close="statsPanel"]'), on: (() => { const e = document.elementFromPoint(p.right - 30, p.top + 28); const n = (x) => x.tagName.toLowerCase() + (x.id ? '#' + x.id : '') + (typeof x.className === 'string' && x.className ? '.' + x.className.trim().split(/\\s+/).join('.') : ''); const out = []; for (let x = e; x && out.length < 4; x = x.parentElement) out.push(n(x)); return e ? out.join(' < ') : 'nothing'; })() }; })()`);
    say(panel.inside && panel.height >= 150 && panel.close, `${at}: an open panel has the picture's height to show itself in, and its close button can be reached`, JSON.stringify(panel));
    await click('hudStats');
    await click('hudDisconnect');

    for (const slug of ['general', 'keys', 'mouse', 'profiles', 'consoles', 'advanced']) {
      await page(`location.hash = '#settings/${slug}'`);
      await until(`!document.getElementById('viewSettings').hidden && [...document.querySelectorAll('.pane')].filter((p) => !p.hidden).length === 1`, 2000);
      await fits(`Settings, ${slug}`);
    }
    say(await page(`[...document.querySelectorAll('.subnav button')].every((b) => { const r = b.getBoundingClientRect(); return r.height > 0 && r.left >= 0 && r.right <= innerWidth; })`), `${at}: all six panes are in sight in the menu of Settings`);
    // "ms" is on sliders of two panes (Keys and Mouse) in both languages.
    await page(`(() => { const f = document.getElementById('setSearch'); f.value = 'ms'; f.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    say((await page(`[...document.querySelectorAll('.pane')].filter((p) => !p.hidden).length`)) > 1, `${at}: a search shows results from several panes`);
    await fits('Settings, search results');

    await open(true);
    await click('ps5Cta2');
    say(await until(`document.body.classList.contains('touch-live') && !document.getElementById('touchLayer').hidden`, 10000), `${at}: connected, the touch pad is up`);
    {
      const g = await page(GHOSTS);
      const first = phone === PHONES[0]; // the browser is the same for both phones: the marks come for the first only
      const words = phone.lang === 'en' ? ['Drag here to move', 'Drag here to look'] : null;
      say(g.rings === 2 && g.wrong.length === 0 && g.coaching === first && (!words || g.words.join('|') === words.join('|')), `${at}: two faint rings show where to move and look${first ? ', with words the first time' : ', without words after the first time'}`, JSON.stringify(g));
      if (first) say(await until(`!document.getElementById('touchLayer').classList.contains('coaching') && localStorage.getItem('gtp.touch.coached') === '1'`, 4500), `${at}: the words go after about three seconds, and the browser remembers them`);
    }
    await fits('the touch pad, held upright');
    await page(`document.querySelector('.tc-menu').click()`);
    await fits('the menu of the touch pad');
    await everySize(at + ' upright');
    await send('Emulation.setDeviceMetricsOverride', { width: phone.height, height: phone.width, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    await fits('the menu of the touch pad, lying down');
    await page(`document.querySelector('.tc-menu').click()`);
    await fits('the touch pad, lying down');
    await everySize(at + ' lying down');
  }
  // Lying down, and in full screen either way: the picture is whole and as large as the screen allows (one side of it is the
  // screen's), the page is not zoomed, and nothing over the picture lies on something else. Three phones, three proportions.
  const PICTURE = `(() => {
    const seen = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false; } return true; };
    const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
    const pic = document.getElementById('game'), R = pic.getBoundingClientRect(), fit = getComputedStyle(pic).objectFit;
    const k = Math.min(R.width / pic.width, R.height / pic.height), w = pic.width * k, h = pic.height * k;
    const c = { left: R.left + (R.width - w) / 2, top: R.top + (R.height - h) / 2 };
    const inView = c.left >= -1 && c.top >= -1 && c.left + w <= innerWidth + 1 && c.top + h <= innerHeight + 1;
    const fills = Math.max(w / innerWidth, h / innerHeight);
    const ctrls = [...document.querySelectorAll('.hud button, .hud .hud-pill, .hud .panel, .hud-more, .hud-bar, .hud-tip, .key-guide, .touch-layer .tc, .touch-layer .tc-menu')].filter(seen);
    const overlap = [];
    for (let i = 0; i < ctrls.length; i++) for (let j = i + 1; j < ctrls.length; j++) { const a = ctrls[i], b = ctrls[j]; if (a.contains(b) || b.contains(a)) continue; const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); if (x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1) overlap.push(name(a) + ' on ' + name(b)); }
    return { fit, inView, fills: Math.round(fills * 100), zoom: visualViewport.scale, viewport: document.querySelector('meta[name=viewport]').content, overlap: [...new Set(overlap)].slice(0, 4) };
  })()`;
  const pictureFits = async (where) => {
    const p = await page(PICTURE);
    say(p.fit === 'contain' && p.inView && p.fills >= 99 && p.zoom === 1 && p.overlap.length === 0, `${where}: the picture is whole, as large as the screen allows, and nothing over it lies on anything else`, `${p.fills}% of the screen, ${p.fit}, ${p.inView ? 'in view' : 'PAST THE EDGE'}${p.overlap.length ? ', ' + p.overlap.join('; ') : ''}`);
    return p;
  };
  for (const phone of [{ width: 844, height: 390 }, { width: 667, height: 375 }, { width: 568, height: 320 }]) {
    const at = `${phone.width}x${phone.height} lying down`;
    for (const touchPad of [false, true]) {
      await send('Emulation.setDeviceMetricsOverride', { width: phone.width, height: phone.height, deviceScaleFactor: 2, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
      await send('Page.navigate', { url: `${bridge.url}?lang=en` });
      await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
      await page(`localStorage.setItem('gtp.touch', '${touchPad ? 1 : 0}'); localStorage.removeItem('gtp.keyGuide'); localStorage.setItem('gtp.look', JSON.stringify({ fit: 'cover' }))`);
      await send('Page.navigate', { url: `${bridge.url}?lang=en` });
      await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
      if (!touchPad) {
        // Before connecting, the main button is whole, on the screen and above the menu bar at the bottom (it was under it).
        await sleep(300);
        const b = await page(`(() => { const r = document.getElementById('ps5Cta2').getBoundingClientRect(), nav = document.querySelector('.nav').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), nav: Math.round(nav.top), hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id }; })()`);
        say(b.top >= 0 && b.bottom <= b.nav && b.hit === 'ps5Cta2', `${at}: the main button before connecting is above the menu bar and can be pressed`, JSON.stringify(b));
      }
      await page(`document.getElementById('ps5Cta2').click()`);
      await until(`!document.getElementById('hud').hidden && document.getElementById('game').width > 640`, 10000);
      await sleep(400);
      await page(`document.getElementById('ps5Stage').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 60, clientY: 120 }))`);
      const p = await pictureFits(`${at}, ${touchPad ? 'the touch pad' : 'connected, with the bar'} (an old "Fill" choice saved)`);
      say(/maximum-scale=1/.test(p.viewport), `${at}: the page cannot be zoomed while a game is on`, p.viewport);
      if (!touchPad) {
        // Covered by itself, and the bar's button says so: pressed, it takes the picture back to the card...
        const pressed = () => page(`document.getElementById('hudFull').getAttribute('aria-pressed')`);
        const covers = () => page(`(() => { const r = document.getElementById('ps5Stage').getBoundingClientRect(); return r.top <= 0 && r.height >= innerHeight - 1; })()`);
        say((await pressed()) === 'true' && (await covers()), `${at}: a game on covers the screen, and the full screen button shows it as on`);
        await page(`document.getElementById('hudFull').click()`);
        await sleep(400);
        say((await pressed()) === 'false' && !(await covers()), `${at}: the same button takes the picture back to the page`);
        // ...and again, to full screen.
        await page(`document.getElementById('hudFull').click()`);
        await sleep(400);
        say((await pressed()) === 'true', `${at}: and once more to full screen`);
        await pictureFits(`${at}, full screen`);
        await page(`document.getElementById('hudFull').click()`);
      } else {
        const g = await page(GHOSTS);
        say(g.rings === 2 && g.wrong.length === 0, `${at}: the touch pad's two faint rings are on their own side and on no button`, JSON.stringify(g));
        await everySize(at);
        // A controller comes and goes: the drawn buttons make room for the game, and are back when it is gone.
        const drawn = `[...document.querySelectorAll('.touch-layer .tc')].filter((b) => b.getBoundingClientRect().height > 0).length`;
        await page(`(() => { window.realPads = navigator.getGamepads; const b = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })); navigator.getGamepads = () => [{ id: 'Wireless Controller (STANDARD GAMEPAD)', connected: true, mapping: 'standard', index: 0, axes: [0, 0, 0, 0], buttons: b }]; })()`);
        const without = await until(`${drawn} === 0`, 2000);
        const menuStays = await page(`document.querySelector('.tc-menu').getBoundingClientRect().height > 0`);
        await page(`navigator.getGamepads = () => []`);
        say(without && menuStays && (await until(`${drawn} === 18`, 2000)), `${at}: with a controller connected only the menu stays over the picture, and the buttons come back without it`);
        await page(`document.querySelector('.tc-menu').click()`);
        const reach = await page(`(() => { const p = document.querySelector('.tc-panel'), b = [...p.querySelectorAll('button')].find((x) => /Disconnect/.test(x.textContent)).getBoundingClientRect(), r = p.getBoundingClientRect(); return { bottom: Math.round(b.bottom), panel: Math.round(r.bottom), scrolls: p.scrollHeight > p.clientHeight + 1 }; })()`);
        say(reach.bottom <= reach.panel && (phone.height < 375 || !reach.scrolls), `${at}: Disconnect in the touch pad's menu is in sight without scrolling`, JSON.stringify(reach));
        await page(`document.querySelector('.tc-menu').click()`);
        const danger = await page(`(() => { const d = [...document.querySelectorAll('.tc-panel button')].find((b) => /Disconnect/.test(b.textContent)), c = [...document.querySelectorAll('.tc-panel button')].find((b) => /Close/.test(b.textContent)); return [d && getComputedStyle(d).color, c && getComputedStyle(c).color, d?.classList.contains('tc-danger')]; })()`);
        say(danger[2] === true && danger[0] !== danger[1], `${at}: Disconnect in the touch pad's menu looks unlike the others`, JSON.stringify(danger));
        // The touch pad's menu: its full screen button says which way it goes, and comes back.
        const fullButton = `[...document.querySelectorAll('.tc-panel button')].find((b) => /Full screen|Exit full screen/.test(b.textContent))`;
        await page(`document.querySelector('.tc-menu').click()`);
        const before = await page(`${fullButton}?.textContent`);
        await page(`${fullButton}.click()`);
        await sleep(400);
        await page(`document.querySelector('.tc-menu').click()`);
        const during = await page(`${fullButton}?.textContent`);
        await page(`${fullButton}.click()`);
        await sleep(400);
        const after = await page(`[document.fullscreenElement === null && !document.body.classList.contains('stage-full'), ${fullButton}?.textContent]`);
        say(before === 'Full screen' && during === 'Exit full screen' && after[0] && after[1] === 'Full screen', `${at}: the touch pad's menu goes into full screen and back out, and says which`, `${before} → ${during} → ${after[1]}`);
      }
      await page(`document.getElementById('hudDisconnect').click()`);
      if (!touchPad) {
        await sleep(300);
        say(!/maximum-scale/.test(await page(`document.querySelector('meta[name=viewport]').content`)), `${at}: after the game the page zooms again`);
      }
    }
  }
  for (const phone of PHONES) {
    await send('Emulation.setDeviceMetricsOverride', { width: phone.width, height: phone.height, deviceScaleFactor: 2, mobile: true });
    await send('Page.navigate', { url: `${bridge.url}?lang=${phone.lang}` });
    await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
    await page(`localStorage.setItem('gtp.touch', '0')`);
    await send('Page.navigate', { url: `${bridge.url}?lang=${phone.lang}` });
    await until(`document.readyState === 'complete' && !!document.querySelector('#ps5Consoles .console')`, 8000);
    await page(`document.getElementById('ps5Cta2').click()`);
    await until(`!document.getElementById('hud').hidden && document.getElementById('game').width > 640`, 10000);
    await page(`document.getElementById('hudFull').click()`);
    await sleep(400);
    await pictureFits(`${phone.width}x${phone.height} upright, full screen`);
    await page(`document.getElementById('hudFull').click()`);
    await page(`document.getElementById('hudDisconnect').click()`);
  }

  ws.close();
  console.log(failed ? '\nE2E PHONE FAIL' : '\nE2E PHONE PASS');
} catch (e) {
  failed = true;
  console.error(String(e?.message ?? e));
} finally {
  child.kill();
  await bridge.close();
  setTimeout(() => {
    try {
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the browser may still hold files for a moment */
    }
    process.exit(failed ? 1 : 0);
  }, 800);
}
