// SPDX-License-Identifier: AGPL-3.0-only
//
// The controls over the picture: full screen, a bar that shows when the mouse moves and goes away when the game has the
// mouse, a signal indicator with a chart of the connection, screenshots and clips, the options panel, the key layout.
// The decisions (when the bar hides, how good the connection is, names and formats) are in player-logic.ts, where they are
// tested; this file is the part that needs a browser. The input itself stays in tester.ts.

import { QUALITY_PRESETS, type QualityPreset } from '../src/bridge/quality.ts';
import { N_, onLang, t } from '../src/i18n/index.ts';
import {
  captureName, DEFAULT_LOOK, formatClock, HudVisibility, lookFilter, MAX_CLIP_SECONDS, viewportContent, pickClipFormat, lowerQuality, QUALITY_BARS, QUALITY_TEXT, rateConnection, readLook, Series, sessionActive, signalReadout, StepDownAdvisor, type LinkQuality, type PictureLook,
} from './player-logic.ts';
import { convertSensitivity, dismissMeasuring, FEEL_PRESETS, offerMeasuring, presetOf, SENS_GAMES, stepSensitivity, type SensSource } from './mouse-feel.ts';
import { BACKDROP_WIDTH, hasPicture, sparkPlan } from './stage-look.ts';
import { consoleName } from './ps5.ts';
import { study } from './study-ui.ts';
import { keyLayout, mouseFeel, stage, streamStats } from './tester.ts';
import { overlayLines } from './stats-overlay.ts';
import { KEY_STYLES, type KeyStyle } from './key-style.ts';
import { save, saved, toast, toastOffer, wireTabs } from './ui.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const player = $<HTMLElement>('ps5Stage');
const hudEl = $<HTMLElement>('hud');
const canvas = stage.canvas;
/** Where the console's picture is: the same canvas, or with ?worker=1 the one over it that a worker draws on. */
const picture = stage.picture;
const sound = $<HTMLInputElement>('soundToggle');

const hud = new HudVisibility();
let live = false;
let view: 'ps5' | 'lab' | 'settings' = 'ps5';
let playingSince = 0;

// ------------------------------------------------------------------ full screen

type FullApi = 'standard' | 'webkit' | 'none';
const fullApi: FullApi = typeof player.requestFullscreen === 'function' ? 'standard' : typeof (player as unknown as { webkitRequestFullscreen?: unknown }).webkitRequestFullscreen === 'function' ? 'webkit' : 'none';
const fullElement = (): Element | null => document.fullscreenElement ?? (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement ?? null;
const isFull = (): boolean => fullElement() === player || document.body.classList.contains('stage-full');
type KeyboardLock = { lock?: (codes?: string[]) => Promise<void>; unlock?: () => void };
const keyboard = (): KeyboardLock | undefined => (navigator as unknown as { keyboard?: KeyboardLock }).keyboard;
let keyboardLocked = false;
let toldAboutEsc = false;

/**
 * Full screen for the player (picture, bar and panels together). Where the browser has none for a page (an iPhone), the
 * player covers the window instead, which is as far as such a browser lets a page go; "Add to Home Screen" is the rest.
 */
async function enterFull(): Promise<void> {
  autoCovered = false; // asked for: it stays when the phone is turned
  if (fullApi === 'none') {
    document.body.classList.add('stage-full');
  } else {
    try {
      const request = fullApi === 'standard' ? player.requestFullscreen({ navigationUI: 'hide' }) : (player as unknown as { webkitRequestFullscreen(): Promise<void> | void }).webkitRequestFullscreen();
      await request;
    } catch {
      document.body.classList.add('stage-full'); // refused (an embedded page, a policy): cover the window all the same
    }
    // With the keyboard locked, the browser keeps Esc (and shortcuts like Ctrl+W) for the page: Esc then only lets go of
    // the mouse, and holding it leaves full screen. Without it, Esc does both at once, which is what a browser does.
    try {
      await keyboard()?.lock?.(['Escape', 'KeyW', 'KeyT', 'KeyN', 'KeyS', 'KeyR', 'KeyP', 'F5']);
      keyboardLocked = !!keyboard()?.lock;
    } catch {
      keyboardLocked = false;
    }
    // A phone is held sideways to play.
    try {
      await (screen.orientation as unknown as { lock?: (o: string) => Promise<void> }).lock?.('landscape');
    } catch {
      /* not allowed here (iPhone, a desktop): nothing to do */
    }
  }
  hud.poke(performance.now());
  paintFull();
  if (keyboardLocked && live && !toldAboutEsc) {
    toldAboutEsc = true;
    toast(t('Full screen. Esc releases the mouse; hold it to leave full screen.'), 'info', 5000);
  }
}

async function exitFull(): Promise<void> {
  autoCovered = false; // put away on purpose: not covered again until the phone is turned or the next game
  document.body.classList.remove('stage-full');
  if (keyboardLocked) {
    keyboard()?.unlock?.();
    keyboardLocked = false;
  }
  try {
    (screen.orientation as unknown as { unlock?: () => void }).unlock?.();
  } catch {
    /* nothing was locked */
  }
  if (fullElement()) {
    try {
      await (document.exitFullscreen?.() ?? (document as unknown as { webkitExitFullscreen?: () => Promise<void> }).webkitExitFullscreen?.());
    } catch {
      /* already out */
    }
  }
  paintFull();
}

const toggleFull = (): Promise<void> => (isFull() ? exitFull() : enterFull());

function paintFull(): void {
  const on = isFull();
  $<HTMLButtonElement>('hudFull').setAttribute('aria-pressed', String(on));
  $<HTMLButtonElement>('hudFull').title = on ? t('Exit full screen (F)') : t('Full screen (F)');
  $('hudFullIcon').setAttribute('href', on ? '#i-shrink' : '#i-expand');
  $('heroFullIcon').setAttribute('href', on ? '#i-shrink' : '#i-expand');
  $<HTMLButtonElement>('heroFull').setAttribute('aria-pressed', String(on));
  player.dataset.full = String(on); // app.css asks for this where a rule has to work on an iPhone too, which may not know :fullscreen
  holdZoom();
  // The touch pad's menu says which way its button goes.
  document.dispatchEvent(new CustomEvent('gtp:full', { detail: { on } }));
}

// A phone lying down: a game covers the screen by itself as soon as it is on (in the card the picture had what the page's
// header and the key guide left: 254×143 of 844×390). It is the window-covering full screen, so the button of the bar
// shows it as on and takes it back to the card; held upright again, the card comes back by itself.
const phoneLyingDown = matchMedia('(pointer: coarse) and (orientation: landscape) and (max-height: 560px)');
let autoCovered = false;
function autoCover(): void {
  if (live && phoneLyingDown.matches && !isFull() && !document.body.classList.contains('touch-live')) {
    document.body.classList.add('stage-full');
    autoCovered = true;
    paintFull();
  } else if (autoCovered && (!live || !phoneLyingDown.matches) && !fullElement()) {
    document.body.classList.remove('stage-full');
    autoCovered = false;
    paintFull();
  }
}
phoneLyingDown.addEventListener('change', autoCover);

// While a game is on, or in full screen, the page is not zoomed (see viewportContent): what zoomed it was a pinch or a
// double tap on the picture, and an iPhone gives no gesture back to undo it while the touch pad covers the page.
const viewportMeta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
function holdZoom(): void {
  const content = viewportContent(live || isFull());
  if (viewportMeta && viewportMeta.content !== content) viewportMeta.content = content;
}
// An iPhone zooms on these whatever the page's viewport says; the touch pad stops them on itself, this on the picture.
for (const type of ['gesturestart', 'gesturechange', 'dblclick'] as const) {
  player.addEventListener(type, (e) => {
    if (live || isFull()) e.preventDefault();
  });
}
const onFullChange = (): void => {
  // Left by the browser itself (Esc held, F11): put away what was set up for it.
  if (!fullElement() && !document.body.classList.contains('stage-full')) {
    if (keyboardLocked) {
      keyboard()?.unlock?.();
      keyboardLocked = false;
    }
    try {
      (screen.orientation as unknown as { unlock?: () => void }).unlock?.();
    } catch {
      /* nothing was locked */
    }
  }
  hud.poke(performance.now());
  paintFull();
};
document.addEventListener('fullscreenchange', onFullChange);
document.addEventListener('webkitfullscreenchange', onFullChange);
$<HTMLButtonElement>('hudFull').addEventListener('click', () => void toggleFull());
$<HTMLButtonElement>('heroFull').addEventListener('click', () => void toggleFull());
document.addEventListener('gtp:toggle-fullscreen', () => void toggleFull());

// ------------------------------------------------------------------ the key guide

// What the keys do, in sight: the layout drawn as a pad under the picture, and in full screen above it with the picture a little
// smaller (the layout is in the CSS; tester.ts draws the pad from the profile). It can be hidden, and that is remembered.
const guide = $<HTMLElement>('keyGuide');
const guideOn = (): boolean => saved('gtp.keyGuide') !== '0';
/** What goes over the picture (the bar, the panels, the hero) keeps off the guide: it is told how tall the guide is. */
function sizeGuide(): void {
  player.style.setProperty('--kg-h', guide.hidden ? '0px' : `${guide.offsetHeight}px`);
}
function paintGuide(): void {
  const on = guideOn();
  guide.hidden = !on;
  player.dataset.guide = String(on);
  $<HTMLButtonElement>('keysGuideToggle').setAttribute('aria-pressed', String(on));
  sizeGuide();
}
function setGuide(on: boolean): void {
  save('gtp.keyGuide', on ? '1' : '0');
  paintGuide();
}
// The guide grows and shrinks with the width it has (the pad folds when it is narrow), so its height is followed, not set once.
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(sizeGuide).observe(guide);
$<HTMLButtonElement>('keyGuideHide').addEventListener('click', () => {
  setGuide(false);
  toast(t('Key guide hidden. Press B, or open the key layout (K), to show it again.'), 'info');
});
$<HTMLButtonElement>('keysGuideToggle').addEventListener('click', () => setGuide(!guideOn()));
paintGuide();

// ------------------------------------------------------------------ a wider picture

const theaterBtn = $<HTMLButtonElement>('hudTheater');
function paintTheater(): void {
  const on = document.body.classList.contains('theater');
  theaterBtn.setAttribute('aria-pressed', String(on));
  theaterBtn.title = on ? t('Turn off wide view (T)') : t('Wide view (T)');
}
function setTheater(on: boolean): void {
  document.body.classList.toggle('theater', on);
  paintTheater();
  save('gtp.theater', on ? '1' : '0');
}
setTheater(saved('gtp.theater') === '1');
theaterBtn.addEventListener('click', () => setTheater(!document.body.classList.contains('theater')));

// ------------------------------------------------------------------ the panels

const PANELS = ['statsPanel', 'keysPanel', 'feelPanel', 'studyPanel', 'optPanel'] as const;
type PanelId = (typeof PANELS)[number];
const panelEl = (id: PanelId): HTMLElement => $<HTMLElement>(id);
const moreMenu = $<HTMLElement>('hudMoreMenu');
const moreBtn = $<HTMLButtonElement>('hudMore');
const panelButton: Record<PanelId, string> = { statsPanel: 'hudStats', keysPanel: 'hudKeys', feelPanel: 'hudFeel', studyPanel: 'hudStudy', optPanel: 'hudOpts' };

/** The options live in the card beside the picture; while the panel is open they are in it (so they are in reach in full screen). */
function moveOptions(into: 'panel' | 'card'): void {
  const box = $<HTMLElement>('connOptions');
  $<HTMLElement>(into === 'panel' ? 'optPanelSlot' : 'optSlot').append(box);
  $<HTMLElement>('optSlot').dataset.moved = String(into === 'panel');
}

/**
 * The mouse feel lives in the card beside the picture, so it can be changed with the game in view; while its panel over the
 * picture is open (the way to reach it in full screen) it is in the panel, and goes back when the panel closes.
 */
function moveFeel(into: 'panel' | 'card'): void {
  $<HTMLElement>(into === 'panel' ? 'feelPanelSlot' : 'feelSlot').append($<HTMLElement>('feelBody'));
}

function openPanel(id: PanelId, open: boolean): void {
  if (open) {
    // One at a time, the options on the right too: two panels at once would hide both sides of the picture.
    for (const other of PANELS) if (other !== id) openPanel(other, false);
    openMore(false);
    if (id === 'feelPanel') {
      moveFeel('panel');
      paintFeel();
    }
    if (id === 'studyPanel') study.paint();
    if (id === 'statsPanel') paintSparks();
    if (id === 'optPanel') moveOptions('panel');
  } else if (id === 'optPanel' && !panelEl(id).hidden) moveOptions('card');
  else if (id === 'feelPanel' && !panelEl(id).hidden) moveFeel('card');
  panelEl(id).hidden = !open;
  $<HTMLButtonElement>(panelButton[id]).setAttribute('aria-pressed', String(open));
  paintPanelOpen();
}
/** An open panel or menu keeps the bar in sight. */
function paintPanelOpen(): void {
  hud.panelOpen = PANELS.some((p) => !panelEl(p).hidden) || !moreMenu.hidden;
  hud.poke(performance.now());
}
const togglePanel = (id: PanelId): void => openPanel(id, panelEl(id).hidden);
const closePanels = (): void => {
  PANELS.forEach((p) => openPanel(p, false));
  openMore(false);
};

// More: screenshot, recording, wide view and the study, with their names. It closes when one of them is used, on a click
// elsewhere, when the focus leaves it, and on Esc (which gives the focus back to its button). It never takes the mouse back
// for the game: that is a click on the picture.
function openMore(open: boolean): void {
  if (moreMenu.hidden === !open) return;
  if (open) for (const p of PANELS) openPanel(p, false);
  moreMenu.hidden = !open;
  moreBtn.setAttribute('aria-expanded', String(open));
  if (open) moreMenu.querySelector<HTMLButtonElement>('button')?.focus();
  paintPanelOpen();
}
moreBtn.addEventListener('click', () => openMore(moreMenu.hidden));
for (const b of moreMenu.querySelectorAll('button')) b.addEventListener('click', () => openMore(false));
document.addEventListener('pointerdown', (e) => {
  if (!moreMenu.hidden && !moreMenu.contains(e.target as Node) && !moreBtn.contains(e.target as Node)) openMore(false);
});
moreMenu.addEventListener('focusout', (e) => {
  const to = e.relatedTarget as Node | null;
  if (to && !moreMenu.contains(to) && to !== moreBtn) openMore(false);
});
$<HTMLButtonElement>('hudStats').addEventListener('click', () => togglePanel('statsPanel'));
$<HTMLButtonElement>('hudKeys').addEventListener('click', () => togglePanel('keysPanel'));
$<HTMLButtonElement>('hudFeel').addEventListener('click', () => togglePanel('feelPanel'));
$<HTMLButtonElement>('hudStudy').addEventListener('click', () => togglePanel('studyPanel'));
$<HTMLButtonElement>('hudOpts').addEventListener('click', () => togglePanel('optPanel'));
$<HTMLButtonElement>('hudQuality').addEventListener('click', () => togglePanel('statsPanel'));
for (const b of hudEl.querySelectorAll<HTMLButtonElement>('[data-close]')) b.addEventListener('click', () => openPanel(b.dataset.close as PanelId, false));

// ------------------------------------------------------------------ the mouse feel

// The card beside the picture (my PS5, the options, the route) and the mouse feel each show one part at a time.
for (const list of document.querySelectorAll<HTMLElement>('[role="tablist"][data-tabs]')) wireTabs(list);

const feelHint = $<HTMLElement>('feelHint');
const feelPresets = $<HTMLElement>('feelPresets');
for (const p of FEEL_PRESETS) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.preset = p.id;
  b.textContent = t(p.name);
  b.addEventListener('click', () => mouseFeel.set(p.set));
  feelPresets.append(b);
}
const feelSliders = [
  { input: $<HTMLInputElement>('qSens'), out: $<HTMLOutputElement>('q_sens'), key: 'degPerCount', text: (v: number) => v.toFixed(3) },
  { input: $<HTMLInputElement>('qSmooth'), out: $<HTMLOutputElement>('q_smooth'), key: 'smoothingMs', text: (v: number) => v.toFixed(0) },
  { input: $<HTMLInputElement>('qFade'), out: $<HTMLOutputElement>('q_fade'), key: 'smoothingFadeRate', text: (v: number) => (v === 0 ? t('Off') : v.toFixed(0)) },
  { input: $<HTMLInputElement>('qCarry'), out: $<HTMLOutputElement>('q_carry'), key: 'carryMs', text: (v: number) => v.toFixed(0) },
] as const;
for (const sl of feelSliders) sl.input.addEventListener('input', () => mouseFeel.set({ [sl.key]: Number(sl.input.value) }));

/** Show what the profile has (it changes from here, from the settings page, and from the keys while playing). */
function paintFeel(): void {
  const f = mouseFeel.read();
  for (const sl of feelSliders) {
    sl.input.value = String(f[sl.key]);
    sl.out.textContent = sl.text(f[sl.key]);
  }
  const now = presetOf(f);
  for (const b of feelPresets.querySelectorAll<HTMLButtonElement>('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.preset === now));
    const preset = FEEL_PRESETS.find((p) => p.id === b.dataset.preset);
    if (preset) b.textContent = t(preset.name); // drawn again here as well, so that a change of language is seen
  }
  const hint = FEEL_PRESETS.find((p) => p.id === now)?.hint;
  feelHint.textContent = hint ? t(hint) : t('Values set by hand.');
}
document.addEventListener('gtp:profile', paintFeel);
paintFeel();

// The sensitivity from another game, or from cm/360 and DPI (mouse-feel.ts): it sets the slider above, and says when the
// console game's top turn speed is below an ordinary quick movement of the hand.
{
  const from = $<HTMLSelectElement>('sensFrom');
  const value = $<HTMLInputElement>('sensValue');
  const dpi = $<HTMLInputElement>('sensDpi');
  const note = $<HTMLElement>('sensNote');
  dpi.value = saved('gtp.dpi') || '800';
  const options = (): void => {
    const was = from.value;
    from.textContent = '';
    for (const g of SENS_GAMES) from.append(new Option(g.name, g.id));
    from.append(new Option(t('Centimetres per full turn (cm/360)'), 'cm360'));
    from.value = was || SENS_GAMES[0]!.id;
    value.placeholder = from.value === 'cm360' ? 'cm' : t('Sensitivity in that game');
  };
  options();
  from.addEventListener('change', options);
  onLang(options);
  let said: (() => string) | null = null;
  onLang(() => void (said && (note.textContent = said())));
  $<HTMLButtonElement>('sensApply').addEventListener('click', () => {
    const n = Number(value.value);
    const d = Number(dpi.value);
    const game = SENS_GAMES.find((g) => g.id === from.value);
    const source: SensSource = game ? { kind: 'game', yaw: game.yaw, sens: n } : { kind: 'cm360', cm: n };
    const g = mouseFeel.game();
    const r = value.value.trim() === '' ? null : convertSensitivity(source, d, g.maxTurnRateAtFullStick);
    if (!r) {
      said = () => t('Type a number above zero, and the DPI of your mouse.');
      note.textContent = said();
      return;
    }
    save('gtp.dpi', String(d));
    mouseFeel.set({ degPerCount: r.degPerCount });
    said = () =>
      [
        t('Sensitivity {value}: a full turn every {cm} cm at {dpi} DPI.', { value: r.degPerCount.toFixed(4), cm: r.cm360.toFixed(1), dpi: d }),
        r.clamped ? t('That is beyond the slider, so it is set to its end.') : '',
        r.tooFast
          ? t("The game turns at most {rate}°/s: a hand faster than {speed} cm/s asks for more, and the rest is turned after the hand stops (carry-over). Raising the game's own look sensitivity raises that limit.", { rate: g.maxTurnRateAtFullStick.toFixed(0), speed: r.ceilingCmPerSec.toFixed(1) })
          : '',
        g.measured ? '' : t('This game has not been measured, so the result is only as right as the guess of its turn speed.'),
      ].filter(Boolean).join(' ');
    note.textContent = said();
  });
}

// ------------------------------------------------------------------ the key layout, a tab of the mouse feel

// Which keys press which buttons, as a choice of three: the layout for GTA VI, the general one, or the person's own, which is
// changed here key by key (the same editor as Settings → Keys). It is the profile that changes, so the guide under
// the picture follows, and it is kept with the account (tester.ts), so it is the same the next day.
const keyStylesEl = $<HTMLElement>('keyStyles');
const keyEditorEl = $<HTMLElement>('keyStyleEditor');
let keyEditor: { refresh(): void } | null = null;
/** "Own" was asked for while a ready-made layout is in use: the editor is open, and the first change makes the layout the person's own. */
let editingKeys = false;
const KEY_STYLE_NAMES: ReadonlyArray<{ id: KeyStyle; name: string }> = [...KEY_STYLES.map((s) => ({ id: s.id as KeyStyle, name: s.name })), { id: 'custom', name: N_('My own') }];
for (const s of KEY_STYLE_NAMES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.style = s.id;
  b.addEventListener('click', () => {
    editingKeys = s.id === 'custom';
    keyLayout.choose(s.id);
    paintKeys();
  });
  keyStylesEl.append(b);
}
function paintKeys(): void {
  const real = keyLayout.style();
  const now: KeyStyle = editingKeys ? 'custom' : real;
  for (const b of keyStylesEl.querySelectorAll<HTMLButtonElement>('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.style === now));
    b.textContent = t(KEY_STYLE_NAMES.find((s) => s.id === b.dataset.style)!.name);
  }
  const ready = KEY_STYLES.find((s) => s.id === now);
  $<HTMLElement>('keyStyleHint').textContent = ready ? t(ready.hint) : t('Your own layout. Press "+ Key" beside a button and then the key for it; "×" takes a key away. It starts from the layout you had.');
  keyEditorEl.hidden = now !== 'custom';
  if (now === 'custom') {
    if (!keyEditor) keyEditor = keyLayout.mountEditor(keyEditorEl);
    else keyEditor.refresh();
  }
  $<HTMLElement>('keyStyleSaved').textContent =
    keyLayout.kept === 'account' ? t('Saved with your account: the same next time, on any computer.') : keyLayout.kept === 'browser' ? t('Kept in this browser only: the server could not save it for your account.') : '';
}
document.addEventListener('gtp:profile', paintKeys);
document.addEventListener('gtp:settings', paintKeys);
onLang(paintKeys);
paintKeys();

// The delay of the picture is the other half of how a mouse feels (the hand moves, the picture answers): the three ways
// of showing frames (the options panel has the same choice) sit beside the numbers they change.
{
  const select = $<HTMLSelectElement>('playoutMode');
  const row = $<HTMLElement>('feelDelay');
  const paint = (): void => {
    for (const b of row.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.playout === select.value));
  };
  for (const b of row.querySelectorAll<HTMLButtonElement>('button')) {
    b.addEventListener('click', () => {
      select.value = b.dataset.playout ?? 'smooth';
      select.dispatchEvent(new Event('change'));
    });
  }
  select.addEventListener('change', paint);
  paint();
  document.addEventListener('gtp:stats', (e) => {
    if ($<HTMLElement>('q_delay').offsetParent === null) return; // not in sight: in a closed panel or a hidden tab
    const d = (e as CustomEvent<{ delayMs: number; latencyMs: number }>).detail;
    $('q_delay').textContent = t('Display +{delay} ms · input to screen {latency}', { delay: d.delayMs.toFixed(0), latency: d.latencyMs > 0 ? `${d.latencyMs.toFixed(0)} ms` : '-' });
  });
}

// The measuring of the game's response lives in the settings (calibrate-console.ts); here are its buttons and its words, so
// that it can be started with the game in view, which is where the person has to be in order to choose a safe place for it.
{
  const mirror = [
    { from: 'consoleCalibrate', to: 'feelCal', prop: 'disabled' },
    { from: 'consoleCalibrateStop', to: 'feelCalStop', prop: 'hidden' },
    { from: 'consoleCalibrateApply', to: 'feelCalApply', prop: 'hidden' },
  ] as const;
  const sync = (): void => {
    for (const m of mirror) {
      const to = $<HTMLButtonElement>(m.to);
      const from = $<HTMLButtonElement>(m.from);
      if (m.prop === 'disabled') to.disabled = from.disabled;
      else to.hidden = from.hidden;
    }
  };
  const observer = new MutationObserver(sync);
  for (const m of mirror) observer.observe($(m.from), { attributes: true });
  const status = $<HTMLElement>('consoleCalibrateStatus');
  const hint = $<HTMLElement>('feelCalStatus');
  let first = hint.textContent ?? '';
  const show = (): void => void (hint.textContent = status.textContent || first);
  new MutationObserver(show).observe(status, { childList: true, characterData: true, subtree: true });
  // The page puts its own words for the new language into the hint before this runs; they are what it says when the measuring says nothing.
  onLang(() => {
    first = hint.textContent ?? '';
    show();
  });
  for (const [mine, theirs] of [['feelCal', 'consoleCalibrate'], ['feelCalStop', 'consoleCalibrateStop'], ['feelCalApply', 'consoleCalibrateApply']] as const) {
    $<HTMLButtonElement>(mine).addEventListener('click', () => $<HTMLButtonElement>(theirs).click());
  }
  sync();
}

// "This game has not been measured yet": while the profile in use has no measured table the engine works from a guess of
// the game, so the measuring is offered at the top of the mouse feel. "Measure now" opens the tab with the measuring (where
// its progress is said) and starts it; "Not now" puts the offer away for this profile, in this browser.
{
  const note = $<HTMLElement>('measureNote');
  const KEY = 'gtp.measure.dismissed';
  const dismissed = (): string[] => {
    try {
      const v: unknown = JSON.parse(saved(KEY, '[]'));
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const paint = (): void => {
    const g = mouseFeel.game();
    note.hidden = !offerMeasuring(g.measured, g.name, dismissed());
  };
  $<HTMLButtonElement>('measureNoteGo').addEventListener('click', () => {
    document.querySelector<HTMLButtonElement>('[role="tab"][aria-controls="feelTabFine"]')?.click();
    $<HTMLButtonElement>('feelCal').click();
  });
  $<HTMLButtonElement>('measureNoteClose').addEventListener('click', () => {
    save(KEY, JSON.stringify(dismissMeasuring(dismissed(), mouseFeel.game().name)));
    paint();
  });
  document.addEventListener('gtp:profile', paint);
  paint();
}

/** The keys that work while the game has the mouse: sensitivity up and down, the next starting point. */
function feelKey(code: string): boolean {
  if (code === 'PageUp' || code === 'PageDown') {
    const next = stepSensitivity(mouseFeel.read().degPerCount, code === 'PageUp' ? 1 : -1);
    mouseFeel.set({ degPerCount: next });
    toast(t('Mouse sensitivity {value}', { value: next.toFixed(3) }), 'info', 1100);
    return true;
  }
  if (code === 'Home') {
    // The study puts its own candidates in force; cycling the presets under it would make the score about something else.
    if (study.active) {
      toast(t('The feel is not changed during the study. To end it, use Finish in the L panel.'), 'info', 1800);
      return true;
    }
    const now = presetOf(mouseFeel.read());
    const at = FEEL_PRESETS.findIndex((p) => p.id === now);
    const next = FEEL_PRESETS[(at + 1) % FEEL_PRESETS.length]!;
    mouseFeel.set(next.set);
    toast(t('Mouse feel: {name}', { name: t(next.name) }), 'info', 1400);
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ the connection: signal, numbers, charts

const rtt = new Series(60);
const fpsSeries = new Series(60);
const hitchSeries = new Series(60);
const hudQuality = $<HTMLButtonElement>('hudQuality');

function spark(c: HTMLCanvasElement, values: readonly number[], size: number, top: number): void {
  const g = c.getContext('2d');
  if (!g) return;
  const w = c.width;
  const h = c.height;
  g.clearRect(0, 0, w, h);
  const plan = sparkPlan(values, size, top, w, h);
  // The base line always, so that a chart with nothing in it yet is a chart waiting for numbers, not an empty box.
  g.beginPath();
  g.moveTo(0, plan.baseline);
  g.lineTo(w, plan.baseline);
  g.lineWidth = 2;
  g.strokeStyle = 'rgba(163, 180, 197, .35)';
  g.stroke();
  if (plan.points.length === 0) {
    g.fillStyle = '#a3b4c5';
    g.font = `${Math.round(h * 0.34)}px system-ui, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(t('Measuring…'), w / 2, h / 2 - 4);
    return;
  }
  const [first, ...rest] = plan.points;
  g.beginPath();
  g.moveTo(first![0], first![1]);
  for (const [x, y] of rest) g.lineTo(x, y);
  g.lineJoin = 'round';
  g.lineWidth = 3;
  g.strokeStyle = '#5b9bff';
  g.stroke();
  g.lineTo(plan.points.at(-1)![0], h);
  g.lineTo(first![0], h);
  g.closePath();
  g.fillStyle = 'rgba(91, 155, 255, .18)';
  g.fill();
}
/** Both charts of the status panel, drawn when it opens too: they were empty boxes until the next second's numbers came. */
function paintSparks(): void {
  const preset = $<HTMLSelectElement>('qualityPreset').value as QualityPreset;
  spark($<HTMLCanvasElement>('sparkRtt'), rtt.values, rtt.size, 60);
  spark($<HTMLCanvasElement>('sparkFps'), fpsSeries.values, fpsSeries.size, QUALITY_PRESETS[preset]?.fps ?? 60);
}

// A line that cannot carry the picture: the offer of a lighter one (see StepDownAdvisor for when).
const advisor = new StepDownAdvisor();
function offerLowerQuality(from: string): void {
  const lower = lowerQuality(from);
  const select = $<HTMLSelectElement>('qualityPreset');
  const option = lower ? [...select.options].find((o) => o.value === lower) : undefined;
  if (!lower || !option) return;
  toastOffer(t('The picture is not keeping up with this connection. A lighter one would run more smoothly (it connects again, a few seconds).'), t('Switch to "{name}"', { name: option.textContent ?? lower }), () => {
    if (select.value !== from) return; // changed by hand meanwhile
    select.value = lower;
    select.dispatchEvent(new Event('change'));
  });
}
$<HTMLSelectElement>('qualityPreset').addEventListener('change', () => advisor.restart(performance.now()));

interface StatsEvent {
  fps: number; kbps: number; rttMs: number; latencyMs: number; delayMs: number; hitches: number; hitchesTotal: number;
}
/** Has a picture come in this stream? Until then the indicator says the picture is coming, not that there is no signal. */
let sawFrame = false;
function paintSignal(r: ReturnType<typeof signalReadout>, q: LinkQuality): void {
  hudQuality.dataset.q = r.q;
  hudQuality.dataset.bars = String(r.q === 'waiting' ? 0 : QUALITY_BARS[q]);
  hudQuality.title = r.q === 'waiting' ? r.text : t('Connection: {quality} (press for details)', { quality: t(QUALITY_TEXT[q]) });
  $('hudQText').textContent = r.text;
}
document.addEventListener('gtp:stats', (e) => {
  const s = (e as CustomEvent<StatsEvent>).detail;
  rtt.push(s.rttMs);
  fpsSeries.push(s.fps);
  hitchSeries.push(s.hitches);
  const preset = $<HTMLSelectElement>('qualityPreset').value as QualityPreset;
  const q = rateConnection({ fps: s.fps, wantFps: QUALITY_PRESETS[preset]?.fps ?? 0, rttMs: s.rttMs, hitchesLast10s: hitchSeries.sumLast(10) });
  if (advisor.push({ now: performance.now(), fps: s.fps, wantFps: QUALITY_PRESETS[preset]?.fps ?? 0, hitches: s.hitches })) offerLowerQuality(preset);
  if (s.fps > 0) sawFrame = true;
  paintSignal(signalReadout({ fps: s.fps, rttMs: s.rttMs, quality: q, sawFrame }), q);
  if (playingSince) $('cPlayed').textContent = formatClock((performance.now() - playingSince) / 1000);
  if (!panelEl('statsPanel').hidden) {
    $('sparkRttNow').textContent = s.rttMs > 0 ? `${Math.round(s.rttMs)} ms` : '';
    $('sparkFpsNow').textContent = `${s.fps} fps · ${s.kbps} kbps`;
    paintSparks();
  }
});

// ------------------------------------------------------------------ the stream's numbers over the picture (F2)

// Twice a second while it is on and a game is: cheap enough to leave on (a few numbers read, one text node written).
const overlayEl = $<HTMLElement>('statsOverlay');
const overlayBtn = $<HTMLButtonElement>('hudOverlay');
let overlayOn = saved('gtp.statsOverlay', '0') === '1';
let overlayTimer: ReturnType<typeof setInterval> | null = null;
function paintOverlay(): void {
  overlayEl.textContent = overlayLines(streamStats.snapshot()).join('\n');
}
function applyOverlay(): void {
  const show = overlayOn && live;
  overlayEl.hidden = !show;
  overlayBtn.setAttribute('aria-pressed', String(overlayOn));
  if (show && !overlayTimer) {
    paintOverlay();
    overlayTimer = setInterval(paintOverlay, 500);
  } else if (!show && overlayTimer) {
    clearInterval(overlayTimer);
    overlayTimer = null;
  }
}
function toggleOverlay(): void {
  overlayOn = !overlayOn;
  save('gtp.statsOverlay', overlayOn ? '1' : '0');
  applyOverlay();
}
overlayBtn.addEventListener('click', toggleOverlay);
onLang(() => overlayTimer && paintOverlay());

// ------------------------------------------------------------------ screenshot and clip

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

async function screenshot(): Promise<void> {
  if (!live) return;
  const blob = await new Promise<Blob | null>((resolve) => picture.toBlob(resolve, 'image/png'));
  if (!blob) return void toast(t('Could not make the screenshot'), 'err');
  download(blob, captureName(new Date(), 'png'));
  const flash = $<HTMLElement>('shotFlash');
  flash.classList.remove('go');
  void flash.offsetWidth; // restart the animation
  flash.classList.add('go');
  toast(t('Screenshot saved (Downloads folder)'), 'ok');
}
$<HTMLButtonElement>('hudShot').addEventListener('click', () => void screenshot());

let clip: { recorder: MediaRecorder; chunks: Blob[]; startedAt: number; ext: string; mime: string; timer: ReturnType<typeof setInterval> } | null = null;

function startClip(): void {
  if (!live || clip) return;
  if (typeof MediaRecorder === 'undefined' || typeof picture.captureStream !== 'function') return void toast(t('This browser cannot record'), 'warn');
  const format = pickClipFormat((type) => MediaRecorder.isTypeSupported(type));
  if (!format) return void toast(t('This browser has no format it can record in'), 'warn');
  const stream = picture.captureStream(60);
  const audio = stage.captureAudio();
  for (const track of audio?.getAudioTracks() ?? []) stream.addTrack(track);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType: format.type, videoBitsPerSecond: 8_000_000 });
  } catch {
    return void toast(t('Could not start recording'), 'err');
  }
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: format.type.split(';')[0] });
    if (blob.size === 0) return void toast(t('Nothing was recorded'), 'warn');
    download(blob, captureName(new Date(), format.ext));
    toast(t('Recording saved ({size} MB, Downloads folder)', { size: (blob.size / 1_000_000).toFixed(1) }), 'ok');
  };
  recorder.start(1000);
  const startedAt = performance.now();
  const timer = setInterval(() => {
    const s = (performance.now() - startedAt) / 1000;
    $('hudRecTime').textContent = formatClock(s);
    if (s >= MAX_CLIP_SECONDS) {
      toast(t('Recordings are limited to {minutes} min. Saving what there is.', { minutes: MAX_CLIP_SECONDS / 60 }), 'info');
      stopClip();
    }
  }, 250);
  clip = { recorder, chunks, startedAt, ext: format.ext, mime: format.type, timer };
  $('hudRecTime').textContent = '0:00';
  $<HTMLElement>('hudRec').hidden = false;
  paintClip();
  toast(audio ? t('Recording started (R to stop)') : t('Recording started. Sound is not included. (R to stop)'), 'info');
}

function stopClip(): void {
  if (!clip) return;
  clearInterval(clip.timer);
  try {
    clip.recorder.stop();
  } catch {
    /* already stopped */
  }
  clip = null;
  $<HTMLElement>('hudRec').hidden = true;
  paintClip();
}
const toggleClip = (): void => (clip ? stopClip() : startClip());
function paintClip(): void {
  const b = $<HTMLButtonElement>('hudRecBtn');
  b.setAttribute('aria-pressed', String(!!clip));
  b.classList.toggle('recording', !!clip);
  b.title = clip ? t('Stop and save recording (R)') : t('Record (R)');
  $('hudRecLabel').textContent = clip ? t('Stop recording') : t('Record');
  $('hudRecIcon').setAttribute('href', clip ? '#i-stop' : '#i-record');
}
$<HTMLButtonElement>('hudRecBtn').addEventListener('click', toggleClip);

// ------------------------------------------------------------------ sound

const muteBtn = $<HTMLButtonElement>('hudMute');
function paintSound(): void {
  const on = sound.checked;
  muteBtn.setAttribute('aria-pressed', String(!on));
  muteBtn.title = on ? t('Mute (M)') : t('Unmute (M)');
  $('hudMuteIcon').setAttribute('href', on ? '#i-volume' : '#i-mute');
}
const toggleSound = (): void => {
  sound.checked = !sound.checked;
  sound.dispatchEvent(new Event('change'));
};
muteBtn.addEventListener('click', toggleSound);
sound.addEventListener('change', paintSound);
paintSound();

const volume = $<HTMLInputElement>('volume');
{
  const v = Number(saved('gtp.volume', '100'));
  volume.value = String(Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 100);
  stage.setVolume(Number(volume.value) / 100);
}
volume.addEventListener('input', () => {
  stage.setVolume(Number(volume.value) / 100);
  save('gtp.volume', volume.value);
});

// ------------------------------------------------------------------ how the picture looks

let look: PictureLook = DEFAULT_LOOK;
try {
  look = readLook(JSON.parse(saved('gtp.look', 'null')));
} catch {
  look = DEFAULT_LOOK;
}
const lookInputs = { brightness: $<HTMLInputElement>('lookBrightness'), contrast: $<HTMLInputElement>('lookContrast'), saturation: $<HTMLInputElement>('lookSaturation') };

function applyLook(): void {
  // Only the PS5 page: the lab's test games are drawn on the same canvas and are shown as they are.
  const on = view === 'ps5';
  // The stage's canvas and, when a worker draws the picture on one of its own, that one too: the words shown when there is no
  // picture are on the first, and must not look different from the picture they stand in for.
  for (const c of picture === canvas ? [canvas] : [canvas, picture]) {
    c.style.filter = on ? lookFilter(look) : '';
  }
}
function paintLook(): void {
  for (const key of ['brightness', 'contrast', 'saturation'] as const) {
    lookInputs[key].value = String(look[key]);
    $(`o_look${key[0]!.toUpperCase()}${key.slice(1)}`).textContent = `${look[key]}%`;
  }
}
function changeLook(next: PictureLook): void {
  look = next;
  save('gtp.look', JSON.stringify(look));
  paintLook();
  applyLook();
}
for (const key of ['brightness', 'contrast', 'saturation'] as const) lookInputs[key].addEventListener('input', () => changeLook(readLook({ ...look, [key]: Number(lookInputs[key].value) })));
$<HTMLButtonElement>('lookReset').addEventListener('click', () => changeLook(DEFAULT_LOOK));
paintLook();

document.addEventListener('gtp:view', (e) => {
  view = (e as CustomEvent<'ps5' | 'lab' | 'settings'>).detail;
  applyLook();
  if (view !== 'ps5') {
    closePanels();
    if (isFull()) void exitFull();
  }
});
applyLook();

// ------------------------------------------------------------------ the bar: when it shows

function paintHud(): void {
  // The pointer on the bar or on an open panel keeps them there. Asked of the browser each time, so that a panel that closes
  // under the pointer does not leave the bar thinking it is still being pointed at.
  hud.hovering = [$('hudBar'), moreMenu, ...PANELS.map(panelEl)].some((el) => !el.hidden && el.matches(':hover'));
  const visible = hud.visible(performance.now());
  hudEl.dataset.visible = String(visible);
  $<HTMLElement>('hudTip').hidden = stage.locked;
  player.dataset.idle = String(live && !visible && !stage.locked);
  player.dataset.locked = String(stage.locked);
}
setInterval(paintHud, 150);

// The bar is shown at once, not at the next look of the timer: a click that comes right after the mouse moved must land on
// the bar's button, not on the picture under it (which would take the mouse).
const poke = (): void => {
  hud.poke(performance.now());
  paintHud();
};
player.addEventListener('pointermove', poke);
player.addEventListener('pointerdown', poke);
window.addEventListener('keydown', poke);
document.addEventListener('pointerlockchange', () => {
  hud.setLocked(stage.locked, performance.now());
  if (stage.locked) closePanels();
  paintHud();
});
$<HTMLButtonElement>('hudDisconnect').addEventListener('click', () => $<HTMLButtonElement>('bridgeDisconnect').click());

// ------------------------------------------------------------------ the screen stays on while it plays

let wake: { release(): Promise<void> } | null = null;
async function keepAwake(): Promise<void> {
  try {
    const api = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (live && api && !wake && document.visibilityState === 'visible') wake = await api.request('screen');
  } catch {
    /* refused (low power mode) or not there: the device's own timeout decides */
  }
}
document.addEventListener('visibilitychange', () => {
  wake = null; // the browser lets go of it when the page is hidden
  if (document.visibilityState === 'visible') void keepAwake();
});

// ------------------------------------------------------------------ the last frame, behind the box after the stream

// While it plays, a small copy of the picture is kept now and then (only in this page, and in this tab's sessionStorage so
// that a reload keeps it: never sent anywhere). When the stream ends it lies blurred and darkened behind the box over the
// picture, as a console's own menus lie over the game: only if there was a picture to keep.
const BACKDROP_KEY = 'gtp.lastFrame';
const backdrop = document.createElement('div');
backdrop.className = 'stage-backdrop';
backdrop.setAttribute('aria-hidden', 'true');
backdrop.hidden = true;
$<HTMLElement>('ps5Overlay').prepend(backdrop);
const snap = document.createElement('canvas');
snap.width = BACKDROP_WIDTH;
snap.height = Math.round((BACKDROP_WIDTH * 9) / 16);
const kept = document.createElement('canvas');
kept.width = snap.width;
kept.height = snap.height;
let keptAny = false;
function showBackdrop(url: string): void {
  backdrop.style.setProperty("--shot", `url("${url}")`);
  backdrop.hidden = false;
}
function snapFrame(): void {
  if (!live || view !== 'ps5' || document.hidden) return;
  try {
    const g = snap.getContext('2d', { willReadFrequently: true });
    if (!g) return;
    g.drawImage(picture, 0, 0, snap.width, snap.height);
    if (!hasPicture(g.getImageData(0, 0, snap.width, snap.height).data)) return;
    kept.getContext('2d')?.drawImage(snap, 0, 0);
    keptAny = true;
  } catch {
    /* a canvas this browser will not copy: no backdrop, the plain box */
  }
}
setInterval(snapFrame, 1500);
function keepLastFrame(): void {
  if (!keptAny) return;
  const url = kept.toDataURL('image/jpeg', 0.7);
  showBackdrop(url);
  try {
    sessionStorage.setItem(BACKDROP_KEY, url);
  } catch {
    /* full or blocked: it lasts until the page is closed */
  }
}
try {
  const url = sessionStorage.getItem(BACKDROP_KEY);
  if (url?.startsWith('data:image/jpeg;base64,')) showBackdrop(url);
} catch {
  /* blocked: no backdrop until a stream has played */
}

// ------------------------------------------------------------------ the connection starts and ends

document.addEventListener('gtp:link', (e) => {
  const state = (e as CustomEvent<{ state: string }>).detail.state;
  const now = sessionActive(state);
  if (now === live) return;
  live = now;
  hud.setLive(live, performance.now());
  hudEl.hidden = !live;
  player.dataset.live = String(live);
  holdZoom();
  // After the touch pad has been put up or not for this game (on the same event): it covers the screen itself.
  setTimeout(autoCover, 0);
  if (live) {
    keptAny = false; // a new stream: its own frames, not the last one's
    playingSince = performance.now();
    advisor.restart(playingSince);
    rtt.clear();
    fpsSeries.clear();
    hitchSeries.clear();
    sawFrame = false;
    paintSignal(signalReadout({ fps: 0, rttMs: 0, quality: 'none', sawFrame }), 'none');
    $('hudName').textContent = consoleName();
    void keepAwake();
  } else {
    playingSince = 0;
    keepLastFrame();
    $('cPlayed').textContent = '-';
    stopClip(); // what was recorded up to now is kept
    closePanels();
    void wake?.release().catch(() => {});
    wake = null;
    if (keyboardLocked) {
      keyboard()?.unlock?.();
      keyboardLocked = false;
    }
  }
  paintHud();
  applyOverlay();
});

// ------------------------------------------------------------------ keys (when the game does not have them)

const typing = (t: EventTarget | null): boolean => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName));

window.addEventListener('keydown', (e) => {
  if (view !== 'ps5') return;
  if (e.code === 'Escape') {
    // With the keyboard locked the browser leaves Esc to the page, so letting go of the mouse is done here.
    if (stage.locked) stage.unlock();
    else if (!moreMenu.hidden) {
      openMore(false);
      moreBtn.focus();
    } else if (PANELS.some((p) => !panelEl(p).hidden)) closePanels();
    return;
  }
  // The few keys that tune the mouse work while the game has it too (they are not the game's: no layout binds them).
  // F2 is bound by no layout (keymap.ts keeps it free): the stream's numbers come and go while playing too.
  if (live && e.code === 'F2' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(e.target)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    toggleOverlay();
    return;
  }
  if (live && stage.locked && !e.ctrlKey && !e.metaKey && !e.altKey && (study.key(e.code) || feelKey(e.code))) {
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  // A canvas that has the keyboard (reached with Tab, no mouse lock) is playing: its keys are the game's.
  if (stage.locked || e.repeat || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || document.activeElement === canvas || document.querySelector('dialog[open]')) return;
  const act = (fn: () => void): void => {
    e.preventDefault();
    fn();
  };
  switch (e.code) {
    case 'KeyF': return act(() => void toggleFull());
    // The items of More, by their keys, close it as a click on them does.
    case 'KeyT': return act(() => (openMore(false), setTheater(!document.body.classList.contains('theater'))));
    case 'KeyM': return act(toggleSound);
    case 'KeyP': return act(() => (openMore(false), void screenshot()));
    case 'KeyR': return act(() => (openMore(false), toggleClip()));
    case 'KeyS': return act(() => live && togglePanel('statsPanel'));
    case 'KeyK': return act(() => live && togglePanel('keysPanel'));
    case 'KeyB': return act(() => setGuide(!guideOn()));
    case 'KeyG': return act(() => live && togglePanel('feelPanel'));
    case 'KeyL': return act(() => live && togglePanel('studyPanel'));
    case 'KeyO': return act(() => live && togglePanel('optPanel'));
    default:
      if (e.key === '?') act(() => $<HTMLDialogElement>('shortcutsDialog').showModal());
  }
}, true);

$<HTMLButtonElement>('shortcutsOpen').addEventListener('click', () => $<HTMLDialogElement>('shortcutsDialog').showModal());
$<HTMLButtonElement>('shortcutsClose').addEventListener('click', () => $<HTMLDialogElement>('shortcutsDialog').close());

// ------------------------------------------------------------------ a change of language

// The titles that follow the state of a button and the words of the mouse feel panel are put on the screen when something
// changes, not every moment, so they are drawn again here (the page's own words were already put into the new language).
onLang(() => {
  paintFull();
  paintTheater();
  paintClip();
  paintSound();
  paintFeel();
});
