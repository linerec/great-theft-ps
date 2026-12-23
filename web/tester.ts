// SPDX-License-Identifier: AGPL-3.0-only
//
// Test bed page: real keyboard and mouse -> MappingEngine -> virtual pad -> a pad-only game
// (a small FPS, or a GTA V style third-person game). The games never see a keyboard or a mouse.
// Everything runs on a fixed 250 Hz clock.

import { MappingEngine } from '../src/engine/engine.ts';
import { describeKnobs, ROUND_1, TrialMeter } from '../src/engine/feel-study.ts';
import { consoleProfile, defaultProfile, gtaProfile, parseProfileText, PRESETS, validateProfile, type Profile } from '../src/engine/profile.ts';
import { BUTTON, BUTTON_NAMES, emptyPadState, type VirtualPadState } from '../src/engine/types.ts';
import { FpsGame, defaultGameSettings } from '../src/testbed/fps.ts';
import { applyMeasuredCalibration, measureCalibration, type GameFactory } from '../src/testbed/measure.ts';
import { renderGame } from '../src/testbed/render.ts';
import { TpsGame, defaultTpsSettings } from '../src/testbed/tps.ts';
import { renderTps } from '../src/testbed/tpsrender.ts';
import { CODEC, type VideoHeader } from '../src/bridge/protocol.ts';
import { QUALITY_PRESETS, megabytesPerHour, type QualityPreset } from '../src/bridge/quality.ts';
import { clearMissing, getLang, LANG_NAMES, missingKeys, N_, onLang, t, translate } from '../src/i18n/index.ts';
import { BridgeClient, rtcWanted } from './bridge-client.ts';
import { mountKeymap, PadLights, renderPadMap } from './keymap.ts';
import { chooseStyle, styleOf, type KeyStyle } from './key-style.ts';
import { mountTouch, prefersTouch } from './touch.ts';
import { stickStart } from '../src/engine/touchpad.ts';
import { AudioPlayer } from './audio-player.ts';
import { audioTargetMs, TypicalDecode } from './audio-schedule.ts';
import { mountConsoleCalibration } from './calibrate-console.ts';
import { GamepadInput, mergeGamepad, type PadSample } from './gamepad.ts';
import { VideoPlayer } from './video-player.ts';
import { WorkerVideoPlayer, workerPictureSupported } from './video-worker-client.ts';
import { saveSetupFile, startNeuralScreen } from './dlss5.ts';
import { isWindows, neuralScreenCheck, platformOfThisDevice, rendererOfThisDevice, type PcCheck } from './pc-check.ts';
import { ENHANCE_MODES, ENHANCE_NAMES, GlUpscaler, outputSize, parseEnhance, VideoElementOutput, videoOutputSupported, type EnhanceMode, type FrameOutput } from './enhance.ts';
import { RawMouseGate, SENSITIVITY_MAX, SENSITIVITY_MIN, type Feel } from './mouse-feel.ts';
import { fallbackTextBox, padBusy, pictureFallback, rateConnection, Series, sessionActive, touchStatus } from './player-logic.ts';
import { save, saved, toast, toastOffer } from './ui.ts';
import { decodeProfileLink, profileFromHash, profileLink } from './profile-link.ts';
import { claimTitle, profileForTitle, type RunningTitle } from './game-profile.ts';
import { latestThatFit, parseKeyScript } from './snap-script.ts';
import { connectionHints, startingQuality } from './quality-choice.ts';
import { codecChoice, codecToAsk, hevcBrokenHere, hevcName, type HevcName } from './codec-choice.ts';
import { Rumble, parseStrength } from './rumble.ts';
import { DualSenseHid, isDualSenseId } from './dualsense-hid.ts';
import { HardwareDecode, type OverlaySnapshot } from './stats-overlay.ts';
import { findSpsCodec } from '../src/bridge/h264.ts';
import { findHevcCodec } from '../src/bridge/hevc.ts';
import type { DisplaySample } from '../src/bridge/playout.ts';

const TICK = 0.004;
type Mode = 'fps' | 'tps' | 'console';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const view = $<HTMLCanvasElement>('game');
const viewCtx = view.getContext('2d') as CanvasRenderingContext2D;
const padCanvas = $<HTMLCanvasElement>('pad');
const ctx = padCanvas.getContext('2d') as CanvasRenderingContext2D;
const params = new URLSearchParams(location.search);

const modeParam = params.get('mode');
// The console is the main thing; the test games live in the practice view ("Practice" in the page) and are chosen with ?mode=fps or ?mode=tps.
let mode: Mode = modeParam === 'tps' || modeParam === 'fps' ? modeParam : 'console';
export type { Mode };
const fps = new FpsGame(defaultGameSettings());
const tps = new TpsGame(defaultTpsSettings());
/** The test game the readouts refer to. In console mode there is no game, so this is only a placeholder. */
const active = (): FpsGame | TpsGame => (mode === 'tps' ? tps : fps);
// The console starts from a generic game (measured per game, see mouseFeel and the offer to measure) and the chosen feel;
// the test beds from their own plain presets.
const presetProfile = (m: Mode): Profile => (m === 'tps' ? gtaProfile() : m === 'console' ? consoleProfile() : defaultProfile());

const client = new BridgeClient();
/**
 * ?worker=1, a prototype: the console's picture is decoded and drawn by a worker (web/video-worker.ts) instead of on
 * this thread, which also steps the input every 4 ms and runs the interface. The worker cannot have the stage's canvas:
 * that one has this thread's 2D context for the practice games, and a canvas with a context cannot be handed over. So the
 * picture gets a canvas of its own, laid exactly over the stage's (app.css `.picture-over`) and in the page only while
 * there is a picture to show (renderView). The mouse, the keyboard and the lock stay with the stage's canvas under it.
 * Null without the flag, and in a browser that cannot hand a canvas to a worker.
 */
const overlay: HTMLCanvasElement | null = params.get('worker') === '1' && workerPictureSupported() ? document.createElement('canvas') : null;
if (overlay) {
  overlay.className = 'picture-over';
  overlay.width = view.width;
  overlay.height = view.height;
  overlay.hidden = true;
  overlay.setAttribute('aria-hidden', 'true'); // the stage's canvas under it has the name and the keyboard
  view.after(overlay);
} else if (params.get('worker') === '1') {
  toast(t('This browser cannot draw the picture in a worker. The page draws it itself.'), 'warn');
}
const pictureWorker = (): Worker => new Worker(new URL('./video-worker.ts', import.meta.url), { type: 'module' });
const player: VideoPlayer | WorkerVideoPlayer = overlay ? new WorkerVideoPlayer(pictureWorker(), overlay.transferControlToOffscreen()) : new VideoPlayer(view);
player.fitCanvas = true;
// Without this a picture the browser cannot decode was a black screen with nothing said (once per new reason).
player.onError = (reason) => toast(t('The browser could not show the picture: {reason}', { reason }), 'warn');
if (player instanceof WorkerVideoPlayer) player.onFailure = (reason) => toast(t('The picture worker stopped: {reason}', { reason }), 'err');
/** The canvas the console's picture is on: for what reads its pixels (screenshot, clip, measuring the game) or changes how it looks. */
const picture: HTMLCanvasElement = overlay ?? view;
/** The console's sound. It is unlocked in the tap that connects (see connectConsole). */
const audio = new AudioPlayer();
/** The size the test games draw at. A console's picture resizes the canvas to its own size; this puts it back. */
const BASE_VIEW = { width: view.width, height: view.height };

let profile: Profile = presetProfile(mode);
const engine = new MappingEngine(profile);
let state: VirtualPadState = engine.tick(TICK);
/** What the readout says about the mouse lock: a sentence (N_), shown through t() each time the readout is drawn. */
let lockNote: string = N_('Released');
/**
 * While the console game is being measured (calibrate-console.ts) the pad is not the keyboard's and mouse's: this is the
 * right stick the measurement holds. Null the rest of the time.
 */
let calibStick: { x: number; y: number } | null = null;

// Rotation measurement: mouse counts fed since the mark vs. degrees the game actually turned.
let measureCounts = 0;
let yawMark = 0;

function resetMeasure(): void {
  measureCounts = 0;
  yawMark = active().yawTotal;
}

/** What the hand did, for the study of the mouse feel: the counts since the input loop last looked, and the meter that sorts them by speed. */
export const trialMeter = new TrialMeter();
let meterDx = 0;
let meterDy = 0;

function feedMouse(dx: number, dy: number): void {
  if (calibStick) return;
  engine.mouseMove(dx, dy);
  measureCounts += dx;
  meterDx += dx;
  meterDy += dy;
}

// ---------------------------------------------------------------- controls

interface Field {
  id: string;
  get: () => number;
  set: (v: number) => void;
  digits: number;
  /** true: edits the mapping profile. false: edits a test bed game's hidden settings. */
  profileField: boolean;
}

const field = (profileField: boolean) => (id: string, get: () => number, set: (v: number) => void, digits: number): Field => ({
  id,
  get,
  set,
  digits,
  profileField,
});
const pf = field(true);
const gf = field(false);

const aimLayer = () => profile.layers.find((l) => l.name === 'aim');

const FIELDS: Field[] = [
  pf('degPerCount', () => profile.mouse.degPerCount, (v) => (profile.mouse.degPerCount = v), 3),
  pf('curve', () => profile.mouse.curve, (v) => (profile.mouse.curve = v), 2),
  pf('smoothingMs', () => profile.mouse.smoothingMs, (v) => (profile.mouse.smoothingMs = v), 0),
  pf('smoothingFadeRate', () => profile.mouse.smoothingFadeRate, (v) => (profile.mouse.smoothingFadeRate = v), 0),
  pf('maxTurnRate', () => profile.mouse.maxTurnRate, (v) => (profile.mouse.maxTurnRate = v), 0),
  pf('carryMs', () => profile.mouse.carryMs, (v) => (profile.mouse.carryMs = v), 0),
  pf('maxDeflection', () => profile.mouse.maxDeflection, (v) => (profile.mouse.maxDeflection = v), 2),
  pf('verticalScale', () => profile.mouse.verticalScale, (v) => (profile.mouse.verticalScale = v), 2),
  pf('innerDeadzone', () => profile.inGame.innerDeadzone, (v) => (profile.inGame.innerDeadzone = v), 2),
  pf('maxTurnRateAtFullStick', () => profile.inGame.maxTurnRateAtFullStick, (v) => (profile.inGame.maxTurnRateAtFullStick = v), 0),
  pf('responseCurve', () => profile.inGame.responseCurve, (v) => (profile.inGame.responseCurve = v), 2),
  pf('verticalRateRatio', () => profile.inGame.verticalRateRatio, (v) => (profile.inGame.verticalRateRatio = v), 2),
  pf('tapMs', () => profile.keys.tapMs, (v) => (profile.keys.tapMs = v), 0),
  pf('holdMs', () => profile.keys.holdMs, (v) => (profile.keys.holdMs = v), 0),
  pf('longPressMs', () => profile.keys.longPressMs, (v) => (profile.keys.longPressMs = v), 0),
  pf('doublePressMs', () => profile.keys.doublePressMs, (v) => (profile.keys.doublePressMs = v), 0),
  pf('aimLayerScale', () => aimLayer()?.lookScale ?? 1, (v) => {
    const l = aimLayer();
    if (l) l.lookScale = v;
  }, 2),
  gf('gInnerDeadzone', () => fps.settings.innerDeadzone, (v) => (fps.settings.innerDeadzone = v), 2),
  gf('gMaxTurnRate', () => fps.settings.maxTurnRate, (v) => (fps.settings.maxTurnRate = v), 0),
  gf('gResponseCurve', () => fps.settings.responseCurve, (v) => (fps.settings.responseCurve = v), 2),
  gf('gVerticalRatio', () => fps.settings.verticalRatio, (v) => (fps.settings.verticalRatio = v), 2),
  gf('gAdsLookScale', () => fps.settings.adsLookScale, (v) => (fps.settings.adsLookScale = v), 2),
  gf('tInnerDeadzone', () => tps.settings.innerDeadzone, (v) => (tps.settings.innerDeadzone = v), 2),
  gf('tMaxTurnRate', () => tps.settings.maxTurnRate, (v) => (tps.settings.maxTurnRate = v), 0),
  gf('tResponseCurve', () => tps.settings.responseCurve, (v) => (tps.settings.responseCurve = v), 2),
  gf('tVerticalRatio', () => tps.settings.verticalRatio, (v) => (tps.settings.verticalRatio = v), 2),
  gf('tLookAcceleration', () => tps.settings.lookAcceleration, (v) => (tps.settings.lookAcceleration = v), 2),
  gf('tAimLookScale', () => tps.settings.aimLookScale, (v) => (tps.settings.aimLookScale = v), 2),
];

function syncControls(): void {
  for (const f of FIELDS) {
    $<HTMLInputElement>(f.id).value = String(f.get());
    $<HTMLOutputElement>(`o_${f.id}`).textContent = f.get().toFixed(f.digits);
  }
  $<HTMLSelectElement>('gameMode').value = mode;
  $<HTMLSelectElement>('mouseTarget').value = profile.mouse.target;
  $<HTMLSelectElement>('inShape').value = profile.inGame.deadzoneShape;
  $<HTMLSelectElement>('gShape').value = fps.settings.deadzoneShape;
  $<HTMLSelectElement>('tShape').value = tps.settings.deadzoneShape;
  $<HTMLInputElement>('invertY').checked = profile.mouse.invertY;
  $<HTMLInputElement>('gGyro').checked = fps.settings.gyroAim;
  $<HTMLInputElement>('tAimAssist').checked = tps.settings.aimAssist;
  $<HTMLTextAreaElement>('profileJson').value = JSON.stringify(profile, null, 2);
}

/** Called whenever the profile in use changed in any way. Set once the editor and the legend exist (further down). */
let onProfileChanged: () => void = () => {};

function applyProfile(next: Profile): void {
  profile = next;
  engine.setProfile(profile);
  onProfileChanged();
}

function refreshJson(): void {
  $<HTMLTextAreaElement>('profileJson').value = JSON.stringify(profile, null, 2);
}

for (const f of FIELDS) {
  $<HTMLInputElement>(f.id).addEventListener('input', (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    f.set(v);
    $<HTMLOutputElement>(`o_${f.id}`).textContent = v.toFixed(f.digits);
    if (f.profileField) {
      applyProfile(profile);
      refreshJson();
    }
  });
}

function onSelect(id: string, apply: (value: string) => void, profileSide: boolean): void {
  $<HTMLSelectElement>(id).addEventListener('change', (e) => {
    apply((e.target as HTMLSelectElement).value);
    if (profileSide) applyProfile(profile);
    syncControls();
  });
}
onSelect('mouseTarget', (v) => (profile.mouse.target = v as Profile['mouse']['target']), true);
onSelect('inShape', (v) => (profile.inGame.deadzoneShape = v as Profile['inGame']['deadzoneShape']), true);
onSelect('gShape', (v) => (fps.settings.deadzoneShape = v as 'radial' | 'axial'), false);
onSelect('tShape', (v) => (tps.settings.deadzoneShape = v as 'radial' | 'axial'), false);

$<HTMLInputElement>('invertY').addEventListener('change', (e) => {
  profile.mouse.invertY = (e.target as HTMLInputElement).checked;
  applyProfile(profile);
  syncControls();
});
$<HTMLInputElement>('gGyro').addEventListener('change', (e) => {
  fps.settings.gyroAim = (e.target as HTMLInputElement).checked;
});
$<HTMLInputElement>('tAimAssist').addEventListener('change', (e) => {
  tps.settings.aimAssist = (e.target as HTMLInputElement).checked;
});

/** What the profile line says now, as a way of saying it when that is known (so that it can be said again in a new language). */
let saidProfile: (() => string) | null = null;
/** `text` is the line, or a function that says it in the language of the moment (the line is then said again when the language changes). */
function message(text: string | (() => string), kind: '' | 'error' | 'ok'): void {
  const el = $<HTMLElement>('profileMsg');
  saidProfile = typeof text === 'function' ? text : null;
  el.textContent = typeof text === 'function' ? text() : text;
  el.className = `msg ${kind}`;
}
onLang(() => {
  if (saidProfile) $<HTMLElement>('profileMsg').textContent = saidProfile();
});

/** Which thing the shared stage and the input engine serve: a test game, or the console. The shell (app.ts) decides what is shown. */
export function setMode(next: Mode, loadPreset: boolean): void {
  const from = mode;
  mode = next;
  // Coming back to the console from a test bed: the console's own profile again, not the test bed's preset.
  if (next === 'console' && from !== 'console') applyProfile(workingProfile() ?? consoleProfile());
  $<HTMLElement>('fpsSettings').hidden = mode !== 'fps';
  $<HTMLElement>('tpsSettings').hidden = mode !== 'tps';
  $<HTMLElement>('hintFps').hidden = mode !== 'fps';
  $<HTMLElement>('hintTps').hidden = mode !== 'tps';
  $<HTMLButtonElement>('autoCalibrate').disabled = mode === 'console';
  if (mode !== 'console' && client.state !== 'idle') client.disconnect();
  if (mode !== 'console' && (view.width !== BASE_VIEW.width || view.height !== BASE_VIEW.height)) {
    view.width = BASE_VIEW.width;
    view.height = BASE_VIEW.height;
  }
  if (loadPreset && mode !== 'console') {
    applyProfile(presetProfile(mode));
    engine.releaseAll();
    engine.clearLatched();
  }
  resetMeasure();
  syncControls();
  if (loadPreset && mode !== 'console') {
    const loaded = mode;
    message(
      () =>
        loaded === 'tps'
          ? t('Loaded the GTA V style profile (Shift = auto-mash X, F = get in + switch to vehicle controls).')
          : t('Loaded the first-person FPS default profile.'),
      'ok',
    );
  }
}

// ---------------------------------------------------------------- console (bridge) connection

const bridgeUrl = $<HTMLInputElement>('bridgeUrl');
bridgeUrl.value = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
// Normally there is no token. Only a bridge that listens beyond its own computer prints a URL ending in #token=...;
// take it from there and remove it from the address bar.
let bridgeToken = '';
/** For the other modules of the page (ps5.ts) that call the bridge's /api/. Empty on a bridge that needs no token. */
export const getBridgeToken = (): string => bridgeToken;
/** Which registered console the next connection is for (set by the PS5 page). */
let consoleMac = '';
export const setConsoleMac = (mac: string): void => {
  consoleMac = mac;
};
{
  const local = location.hostname === '127.0.0.1' || location.hostname === 'localhost' || location.hostname === '[::1]';
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) {
    bridgeToken = fromHash;
    // On the bridge's own computer the token is taken out of the address bar. On another device it stays: a phone's
    // "Add to Home Screen" keeps the address as it is, and that is how the page opened from there gets the token.
    if (local) history.replaceState(null, '', location.pathname + location.search);
    else {
      try {
        localStorage.setItem('gtp.token', fromHash);
      } catch {
        /* then the address has to carry it every time */
      }
    }
  } else if (!local) {
    try {
      bridgeToken = localStorage.getItem('gtp.token') ?? '';
    } catch {
      /* no storage */
    }
  }
}

const qualityNote = (): void => {
  const q = QUALITY_PRESETS[$<HTMLSelectElement>('qualityPreset').value as QualityPreset];
  $<HTMLElement>('qualityNote').textContent = t('{width}×{height} {fps}fps {kbps}kbps ≈ {mb}MB/hour', { width: q.width, height: q.height, fps: q.fps, kbps: q.bitrateKbps, mb: megabytesPerHour(q.bitrateKbps).toFixed(0) });
};
onLang(() => qualityNote());
$<HTMLSelectElement>('qualityPreset').addEventListener('change', () => {
  qualityNote();
  save('gtp.quality', $<HTMLSelectElement>('qualityPreset').value);
  if (client.state !== 'ready') return;
  // A console fixes resolution and frame rate when the stream starts: a change means connecting again.
  if (client.link === 'ps5') connectConsole();
  else client.sendJson({ type: 'quality', preset: $<HTMLSelectElement>('qualityPreset').value });
});
// ?quality=saver|balanced|low-latency|quality (measurement runs), else the remembered choice, else what suits the device.
$<HTMLSelectElement>('qualityPreset').value = startingQuality(params.get('quality'), saved('gtp.quality'), { touch: prefersTouch(), ...connectionHints() });
qualityNote();

// ---------------------------------------------------------------- console registration (talks to the bridge's /api/)

interface ApiReply {
  ok: boolean;
  status: number;
  data: Record<string, any>;
}
async function api(method: string, path: string, body?: unknown): Promise<ApiReply> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (bridgeToken) headers.Authorization = `Bearer ${bridgeToken}`;
  const res = await fetch(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { ok: res.ok, status: res.status, data };
}

const regMsg = $<HTMLElement>('regMsg');
/**
 * The line under the registration form. What it says is kept as a way of saying it (not as text), so that it can be said
 * again in the new language when the language changes.
 */
let saying: { text: () => string; kind: 'ok' | 'err' | '' } | null = null;
const say = (text: () => string, kind: 'ok' | 'err' | '' = ''): void => {
  saying = { text, kind };
  regMsg.textContent = text();
  regMsg.dataset.kind = kind;
};
onLang(() => {
  if (saying) regMsg.textContent = saying.text();
});
/** What the bridge's reasons are called for the person (sentences, shown through t()). */
const REG_HINT: Record<string, string> = {
  'account-id-needed': N_('A PSN account ID is needed the first time.'),
  rejected: N_('The console refused. Check that the code is correct and has not changed, and that the account ID is right. Look at the code on the console\'s device-linking screen again and enter it anew.'),
  refused: N_('The console refused the connection. Try again with the console\'s device-linking screen open.'),
  timeout: N_('The console is not responding. Check that it is on, that the device-linking screen is open, and that it is on the same network.'),
  'not-found': N_('The console is not responding at that address.'),
};
/** A reason, and the bridge's own words after it when it gave some. */
const withDetail = (reason: string, message: unknown): string => (message ? t('{reason} ({message})', { reason, message: String(message) }) : reason);

/** Why a call to the bridge's /api/ did not work, in words that say what to do. `null` means no answer at all. */
export function whyNoApi(r: { status: number; data: Record<string, any> } | null): string {
  if (!r) return t('Could not reach the server at this address ({host}). Check that the bridge is running.', { host: location.host });
  if (r.status === 404) return t('This address ({host}) looks like another server that only serves files, not the bridge. Run npm run dev in a terminal and open the address it prints.', { host: location.host });
  if (r.status === 401) return t('The bridge asks for a token. Open the address the bridge printed (#token=…).');
  if (r.status === 403 || r.status === 421) return t('The bridge refused a connection that came to this address. Open the address the bridge printed (usually http://127.0.0.1:port/).');
  return r.data.message
    ? t('The bridge returned an error (HTTP {status}: {message}).', { status: r.status, message: String(r.data.message) })
    : t('The bridge returned an error (HTTP {status}).', { status: r.status });
}

/** Whether a PSN account id was saved at the last look (null: not looked yet). */
let accountWasSaved: boolean | null = null;
async function refreshRegistered(): Promise<void> {
  const list = $<HTMLElement>('regList');
  const r = await api('GET', '/api/consoles').catch(() => null);
  list.textContent = '';
  if (!r || !r.ok) {
    const li = document.createElement('li');
    li.textContent = whyNoApi(r);
    list.append(li);
    return;
  }
  const consoles = (r.data.consoles ?? []) as Array<{ mac: string; nickname: string; target: string; host: string }>;
  for (const c of consoles) {
    const li = document.createElement('li');
    li.textContent = `${c.nickname || t('(no name)')} · ${c.target} · ${c.host} · ${c.mac}  `;
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = t('Delete');
    del.addEventListener('click', () => void api('DELETE', `/api/consoles/${encodeURIComponent(c.mac)}`).then(refreshRegistered));
    li.append(del);
    list.append(li);
  }
  if (consoles.length === 0) {
    const li = document.createElement('li');
    li.textContent = t('None yet.');
    list.append(li);
  }
  const hint = String(r.data.accountHint ?? '');
  $<HTMLElement>('regAccountNote').textContent = r.data.accountIdSaved ? t('(Using the saved account ending in {hint}. Enter another ID to register another account)', { hint }) : t('(Digits or Base64. Needed only the first time)');
  // The account step of the registration is folded away once an id is saved (it is needed only the first time), and only
  // when that changes: a person who opened it to add another account keeps it open.
  const saved = r.data.accountIdSaved === true;
  if (saved !== accountWasSaved) $<HTMLDetailsElement>('regAccountStep').open = !saved;
  accountWasSaved = saved;
  document.dispatchEvent(new CustomEvent('gtp:consoles'));
}
// The list is drawn from what the bridge says, so it is asked again to be drawn in the new language.
onLang(() => void refreshRegistered());

interface FoundHost {
  address: string;
  name: string;
  type: string;
  state: string;
  registered: boolean;
}
/** What the last search found (null: none yet, or it failed), so that the list can be drawn again in another language. */
let foundHosts: FoundHost[] | null = null;
/** The console picked from the cards: its address goes into the address field, which is what is registered. */
function pickHost(address: string): void {
  $<HTMLInputElement>('regAddr').value = address;
  paintHosts();
}
/** One card per console found; the one whose address is in the address field is the chosen one. */
function paintHosts(): void {
  if (!foundHosts) return;
  const box = $<HTMLElement>('regHost');
  const chosen = $<HTMLInputElement>('regAddr').value.trim();
  box.replaceChildren();
  for (const h of foundHosts) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'reg-card';
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(h.address === chosen));
    card.dataset.address = h.address;
    const name = document.createElement('strong');
    name.textContent = h.name || h.type;
    const line = document.createElement('span');
    line.className = 'muted small';
    line.textContent = t('{address} · {state} · {registered}', {
      address: h.address,
      state: h.state === 'ready' ? t('Powered on') : t('Standby'),
      registered: h.registered ? t('Registered') : t('Not registered'),
    });
    card.append(name, line);
    card.addEventListener('click', () => pickHost(h.address));
    box.append(card);
  }
  if (foundHosts.length === 0) {
    const none = document.createElement('p');
    none.className = 'muted small';
    none.textContent = t('(none found)');
    box.append(none);
  }
}
onLang(paintHosts);

$<HTMLButtonElement>('regScan').addEventListener('click', async () => {
  say(() => t('Searching…'));
  const r = await api('GET', '/api/discover').catch(() => null);
  foundHosts = null;
  $<HTMLElement>('regHost').replaceChildren();
  if (!r || !r.ok) return say(() => t('Could not find a console. {reason}', { reason: whyNoApi(r) }), 'err');
  const hosts = (r.data.hosts ?? []) as FoundHost[];
  foundHosts = hosts;
  if (hosts.length === 0) {
    paintHosts();
    $<HTMLDetailsElement>('regAddrBox').open = true;
    return say(() => t('The console is not responding. Check that it is on and on the same network; you can also enter the IP address yourself.'), 'err');
  }
  // A console that is on and not registered yet is the likely one; otherwise the first.
  const likely = hosts.find((h) => h.state === 'ready' && !h.registered) ?? hosts[0]!;
  pickHost(likely.address);
  say(() => (hosts.some((h) => h.state !== 'ready') ? t('A console is in standby. Turn it on to register it.') : t('Consoles found: {count}.', { count: hosts.length })), 'ok');
});
// The address typed by hand: the card with that address (if any) shows as chosen.
$<HTMLInputElement>('regAddr').addEventListener('input', paintHosts);

// Getting the account id from Sony. The page only shows Sony's login link and takes the pasted address; the exchange
// happens in the bridge, and nothing but the last four digits of the id ever comes back.
void api('GET', '/api/psn/login-url')
  .then((r) => {
    if (r.ok && typeof r.data.url === 'string') $<HTMLAnchorElement>('psnLogin').href = r.data.url;
  })
  .catch(() => {});
$<HTMLInputElement>('psnAck').addEventListener('change', (e) => {
  $<HTMLButtonElement>('psnGo').disabled = !(e.target as HTMLInputElement).checked;
});
const PSN_HINT: Record<string, string> = {
  'acknowledge-needed': N_('Read the notice and tick the box first.'),
  'invalid-input': N_('The pasted value is not right. After logging in, copy the whole address from the address bar of the page that says “redirect”.'),
  'sony-error': N_('Sony stopped the login before it finished. Try a private window, turn off any VPN, and wait a few minutes if it says too many requests.'),
  'login-rejected': N_('Sony did not accept the login code. A code can be used only once and expires quickly. Log in again and paste the new address.'),
  network: N_('Could not connect to Sony. Check your internet connection.'),
  'too-many': N_('Too many attempts. Try again in a minute.'),
};
$<HTMLButtonElement>('psnGo').addEventListener('click', async () => {
  const urlInput = $<HTMLInputElement>('psnUrl');
  const button = $<HTMLButtonElement>('psnGo');
  if (!urlInput.value.trim()) return say(() => t('Paste the address of the page that appears after you log in.'), 'err');
  const pasted = urlInput.value;
  urlInput.value = ''; // the one-time code leaves the page the moment it is sent, not after the answer
  button.disabled = true;
  say(() => t('Getting the account ID from Sony…'));
  try {
    const r = await api('POST', '/api/psn/account-id', { redirectUrl: pasted, acknowledge: $<HTMLInputElement>('psnAck').checked });
    if (r.ok) {
      const hint = String(r.data.hint ?? '');
      say(() => t('Account ID fetched and saved (last 4 digits {hint}). Now just enter the code and register.', { hint }), 'ok');
      await refreshRegistered();
    } else {
      const reason = PSN_HINT[String(r.data.error ?? '')] ?? N_('Could not get the account ID.');
      say(() => withDetail(t(reason), r.data.message), 'err');
    }
  } catch {
    say(() => t('Could not connect to the bridge.'), 'err');
  } finally {
    urlInput.value = ''; // a one-time login code does not belong on the page any longer
    button.disabled = !$<HTMLInputElement>('psnAck').checked;
  }
});

$<HTMLButtonElement>('regGo').addEventListener('click', async () => {
  const pinInput = $<HTMLInputElement>('regPin');
  const accountInput = $<HTMLInputElement>('regAccount');
  const address = $<HTMLInputElement>('regAddr').value.trim();
  const pin = pinInput.value.replace(/[\s-]/g, '');
  if (!address) return say(() => t('Pick your PS5 in the first step, or type its IP address.'), 'err');
  if (!/^\d{8}$/.test(pin)) return say(() => t('The code is the 8-digit number shown on the console.'), 'err');
  const body: Record<string, string> = { host: address, pin };
  pinInput.value = ''; // a PIN is single use: off the page as soon as it is sent
  if (accountInput.value.trim()) body.accountId = accountInput.value.trim();
  const labelInput = $<HTMLInputElement>('regLabel');
  if (labelInput.value.trim()) body.label = labelInput.value.trim();
  const button = $<HTMLButtonElement>('regGo');
  button.disabled = true;
  say(() => t('Registering… Do not close the device-linking screen on the console.'));
  try {
    const r = await api('POST', '/api/register', body);
    if (r.ok) {
      const name = String(r.data.console?.nickname || address);
      say(() => t('Registered: {name}', { name }), 'ok');
      accountInput.value = '';
      labelInput.value = '';
      await refreshRegistered();
    } else {
      const reason = REG_HINT[String(r.data.error ?? '')] ?? N_('Could not register.');
      say(() => withDetail(t(reason), r.data.message), 'err');
    }
  } catch {
    say(() => t('Could not connect to the bridge.'), 'err');
  } finally {
    pinInput.value = ''; // a PIN is single use; do not leave it on the page
    button.disabled = false;
  }
});
void refreshRegistered();

// HEVC where this browser decodes it (web/codec-choice.ts): the choice is shown only then, and taken back for good in
// this browser when the player finds that it does not play after all.
const codecSelect = $<HTMLSelectElement>('videoCodec');
let hevcHere: HevcName | null = null;
const hevcBroken = (): boolean => hevcBrokenHere(saved('gtp.hevc.broken'), navigator.userAgent);
codecSelect.value = codecChoice(params.get('codec'), saved('gtp.codec'));
/** Settled once the browser has said whether it decodes HEVC (a measuring run waits for it before connecting). */
const hevcChecked = hevcName().then((name) => {
  hevcHere = name;
  if (name) player.hevcPrefix = name;
  $<HTMLElement>('codecOpt').hidden = !name || hevcBroken();
});
codecSelect.addEventListener('change', () => {
  save('gtp.codec', codecSelect.value);
  // Like the quality: the console fixes the codec when the stream starts.
  if (client.state === 'ready' && client.link === 'ps5') connectConsole();
});
player.onCodecFailed = (_codec, reason) => {
  save('gtp.hevc.broken', navigator.userAgent);
  codecSelect.value = 'h264';
  $<HTMLElement>('codecOpt').hidden = true;
  toast(t('HEVC did not play in this browser ({reason}). Connecting again with H.264, which this browser will keep to.', { reason }), 'warn', 8000);
  if (sessionActive(client.state)) connectConsole();
};

/** The quality the page asks for when it connects: a console fixes resolution, frame rate and codec when the stream starts. */
const chosenQuality = (): { preset: string; codec?: 'hevc' } => ({
  preset: $<HTMLSelectElement>('qualityPreset').value,
  ...(codecToAsk(codecSelect.value, hevcHere, hevcBroken()) === 'hevc' ? { codec: 'hevc' as const } : {}),
});
function connectConsole(): void {
  // A browser lets a page make sound only after a tap or click, and this runs in one: unlock before anything is awaited.
  audio.unlock();
  audio.close();
  player.close();
  hitchesSeen = 0;
  touchHitches.clear();
  touchSawFrame = false;
  skippedSeen = 0;
  lastSample = null;
  streamCodec = '';
  streamHardware = null;
  client.connect(bridgeUrl.value, bridgeToken, consoleMac, chosenQuality(), lockToggle.checked);
}
$<HTMLButtonElement>('bridgeConnect').addEventListener('click', connectConsole);

// ---------------------------------------------------------------- the console's sound
const soundToggle = $<HTMLInputElement>('soundToggle');
try {
  soundToggle.checked = localStorage.getItem('gtp.sound') !== '0';
} catch {
  /* not remembered */
}
audio.setMuted(!soundToggle.checked);
soundToggle.addEventListener('change', () => {
  if (soundToggle.checked) audio.unlock(); // a tap: the right moment to let the browser make sound
  audio.setMuted(!soundToggle.checked);
  try {
    localStorage.setItem('gtp.sound', soundToggle.checked ? '1' : '0');
  } catch {
    /* not remembered */
  }
  showSoundNote();
});
// A phone call or an alarm can stop the page's sound, and a browser may not have let it start. Any tap is a chance to
// let it run again.
document.addEventListener(
  'pointerdown',
  () => {
    if (soundToggle.checked && client.state === 'ready' && audio.contextState !== 'running' && audio.contextState !== 'none') audio.unlock();
  },
  { capture: true, passive: true },
);
/** One line about the sound, in words: off, why there is none, or what is playing. */
function soundNote(): string {
  const a = audio.stats;
  if (!soundToggle.checked) return t('Sound is off');
  if (a.state === 'unsupported') return a.reason;
  if (a.state !== 'playing' || !a.info) return client.state === 'ready' ? t('Waiting for sound') : '';
  if (audio.contextState !== 'running' && !document.hidden) return t('The browser is blocking the sound. Tap the screen once');
  const channels = a.info.channels === 1 ? t('Mono') : a.info.channels === 2 ? t('Stereo') : t('{count}-channel', { count: a.info.channels });
  return t('{rate} kHz {channels} · delay {delay} ms · dropouts {count}', { rate: (a.info.rate / 1000).toFixed(0), channels, delay: a.delayMs, count: a.underruns + a.concealed });
}
function showSoundNote(): void {
  $<HTMLElement>('soundNote').textContent = soundNote();
}
// The reason there is no sound is kept by the player: it says it again in the new language, and then the line is drawn again.
onLang(() => {
  audio.refreshLanguage();
  showSoundNote();
});

// A connection that is not locked is handed over when another of this person's clients asks for the console.
const lockToggle = $<HTMLInputElement>('lockToggle');
try {
  lockToggle.checked = localStorage.getItem('gtp.lock') === '1';
} catch {
  /* storage may be unavailable */
}
lockToggle.addEventListener('change', () => {
  try {
    localStorage.setItem('gtp.lock', lockToggle.checked ? '1' : '0');
  } catch {
    /* not remembered, that is all */
  }
  if (client.state === 'ready') client.sendJson({ type: 'lock', locked: lockToggle.checked });
});

// The data channel (UDP) for the picture, sound and pads; read when a connection starts (bridge-client.ts rtcWanted).
const rtcToggle = $<HTMLInputElement>('rtcToggle');
rtcToggle.checked = rtcWanted();
rtcToggle.addEventListener('change', () => {
  try {
    localStorage.setItem('gtp.rtc', rtcToggle.checked ? 'on' : 'off');
  } catch {
    /* not remembered, that is all */
  }
});

// The console's rumble (web/rumble.ts): to a controller on this device, or the phone itself while playing by touch.
const vibrationToggle = $<HTMLInputElement>('vibrationToggle');
// Chrome and Edge cannot rumble a PS5 controller through the Gamepad API; it is written to over WebHID (web/dualsense-hid.ts).
const ds5 = new DualSenseHid();
const rumble = new Rumble({ touch: () => touchToggle.checked, hid: ds5 });
{
  const strength = $<HTMLSelectElement>('vibrationStrength');
  strength.value = parseStrength(saved('gtp.vibration.strength'));
  rumble.setStrength(parseStrength(strength.value));
  strength.addEventListener('change', () => {
    rumble.setStrength(parseStrength(strength.value));
    save('gtp.vibration.strength', strength.value);
  });
  $<HTMLButtonElement>('vibrationTest').addEventListener('click', () => rumble.test());
  const button = $<HTMLButtonElement>('ds5Connect');
  const note = $<HTMLElement>('vibrationNote');
  let said: (() => string) | null = null;
  const dualSensePlugged = (): boolean => Array.from(navigator.getGamepads?.() ?? []).some((p) => p && isDualSenseId(p.id));
  const paint = (): void => {
    button.hidden = !ds5.available || ds5.connected;
    if (ds5.connected) said = () => t('PS5 controller connected for vibration.');
    else if (said === null && ds5.available && dualSensePlugged()) said = () => t('A PS5 controller is here, but the browser cannot make it vibrate by itself: plug it in by USB and press the button.');
    note.textContent = said ? said() : '';
  };
  ds5.onChange = () => {
    if (!ds5.connected) said = null;
    paint();
  };
  onLang(paint);
  window.addEventListener('gamepadconnected', paint);
  button.addEventListener('click', async () => {
    const r = await ds5.pick();
    if (r === 'bluetooth') said = () => t('That PS5 controller is connected by Bluetooth. Vibration works only over a USB cable.');
    else if (r === 'none') said = () => t('No PS5 controller was chosen.');
    else if (r === 'failed') said = () => t('Could not connect the PS5 controller.');
    paint();
    if (r === 'usb') rumble.test();
  });
  void ds5.restore().then(paint);
  paint();
}
try {
  vibrationToggle.checked = localStorage.getItem('gtp.vibration') !== 'off';
} catch {
  /* storage may be unavailable */
}
rumble.setEnabled(vibrationToggle.checked);
vibrationToggle.addEventListener('change', () => {
  rumble.setEnabled(vibrationToggle.checked);
  try {
    localStorage.setItem('gtp.vibration', vibrationToggle.checked ? 'on' : 'off');
  } catch {
    /* not remembered, that is all */
  }
});
client.onRumble = (strong, weak) => rumble.set(strong, weak);

// ---------------------------------------------------------------- how frames are paced on the screen
//
// 'smooth' holds frames back by the little it takes to keep an even pace when one arrives late; 'immediate' shows
// each frame as it arrives. ?playout=smooth | immediate | <milliseconds> (a fixed delay) is for comparing them.

const playoutSelect = $<HTMLSelectElement>('playoutMode');
function applyPlayout(value: string): void {
  const fixed = /^\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
  const choice = value === 'immediate' || value === 'balanced' ? value : 'smooth';
  if (fixed !== undefined) player.setPlayout({ mode: 'smooth', fixedDelayMs: fixed });
  else if (choice === 'immediate') player.setPlayout({ mode: 'immediate' });
  // ?quick=0 keeps the minute's delay while input goes on too: for measuring what the shorter one gains.
  else player.setPlayout({ mode: 'smooth', maxDelayMs: choice === 'balanced' ? 50 : 100, ...(params.get('quick') === '0' ? { quickWhenActive: false } : {}) });
  playoutSelect.value = choice;
}
{
  let saved = '';
  try {
    saved = localStorage.getItem('gtp.playout') ?? '';
  } catch {
    /* storage may be unavailable */
  }
  applyPlayout(params.get('playout') ?? (saved === 'immediate' || saved === 'balanced' ? saved : 'smooth'));
}
playoutSelect.addEventListener('change', () => {
  applyPlayout(playoutSelect.value);
  try {
    localStorage.setItem('gtp.playout', playoutSelect.value);
  } catch {
    /* not remembered, that is all */
  }
});

// ---------------------------------------------------------------- camera turn prediction (an experiment)
//
// Off unless asked for (the switch, or ?turn=1). Only the page's own player has it: the worker's draws on another thread.

const turnToggle = $<HTMLInputElement>('turnToggle');
function applyTurn(on: boolean): void {
  const can = player instanceof VideoPlayer;
  if (can) player.setTurnPrediction(on);
  turnToggle.checked = on && can;
  turnToggle.disabled = !can;
  paintTurnNote();
}
function paintTurnNote(): void {
  const st = player instanceof VideoPlayer ? player.turnStats : null;
  $<HTMLElement>('turnNote').textContent = !st ? '' : st.ready ? t('On: the picture follows the stick {ms} ms late', { ms: st.lagMs.toFixed(0) }) : t('Learning: turn the camera for a few seconds');
}
onLang(paintTurnNote);
{
  let saved = '';
  try {
    saved = localStorage.getItem('gtp.turn') ?? '';
  } catch {
    /* storage may be unavailable */
  }
  applyTurn((params.get('turn') ?? saved) === '1');
}
turnToggle.addEventListener('change', () => {
  applyTurn(turnToggle.checked);
  try {
    localStorage.setItem('gtp.turn', turnToggle.checked ? '1' : '0');
  } catch {
    /* not remembered, that is all */
  }
});
setInterval(paintTurnNote, 1000);

// ---------------------------------------------------------------- picture enhancement (a test switch)
//
// Off unless asked for (the list, or ?enhance=bilinear | sharpen | fsr | video). The picture then goes to an element of
// its own laid over the stage (as the worker's canvas is: app.css `.picture-over`), where WebGL scales it up to the
// screen's pixels, or a <video> lets the browser's own video upscaler at it (web/enhance.ts). The page's own player only.

const enhanceSelect = $<HTMLSelectElement>('enhanceMode');
const onWindows = isWindows(platformOfThisDevice());
for (const m of ENHANCE_MODES) {
  const option = document.createElement('option');
  option.value = m;
  option.dataset.en = ENHANCE_NAMES[m];
  option.disabled = m === 'dlss5' && !onWindows;
  enhanceSelect.append(option);
}
/** The stage's size on the screen in CSS pixels: the upscalers draw at that times the screen's pixel ratio. */
let stageBox = { w: view.clientWidth, h: view.clientHeight };
new ResizeObserver(() => (stageBox = { w: view.clientWidth, h: view.clientHeight })).observe(view);
const enhanceTarget = (srcW: number, srcH: number): { width: number; height: number } => outputSize(stageBox.w, stageBox.h, devicePixelRatio, srcW, srcH);
/** The mode that is on, as the list shows it. */
let enhanceNow: EnhanceMode = 'off';
function applyEnhance(wanted: EnhanceMode): void {
  const can = player instanceof VideoPlayer;
  let mode: EnhanceMode = can && (wanted !== 'dlss5' || onWindows) ? wanted : 'off';
  if (player instanceof VideoPlayer) {
    const old = player.output;
    player.setOutput(null);
    old?.close();
    old?.element.remove();
    let out: FrameOutput | null = null;
    try {
      if (mode === 'video') {
        if (!videoOutputSupported()) throw new Error(t('this browser cannot show frames made in the page in a video element (Chrome and Edge can)'));
        out = new VideoElementOutput(document.createElement('video'));
      } else if (mode !== 'off' && mode !== 'dlss5') out = new GlUpscaler(document.createElement('canvas'), mode, enhanceTarget);
    } catch (e) {
      toast(t('Picture enhancement could not start: {reason}', { reason: e instanceof Error ? e.message : String(e) }), 'warn');
      mode = 'off';
      out = null;
    }
    if (out) {
      out.element.className = 'picture-over';
      out.element.hidden = true; // renderView shows it while there is a picture
      out.element.setAttribute('aria-hidden', 'true');
      view.after(out.element);
    }
    player.setOutput(out);
  }
  enhanceSelect.value = mode;
  enhanceSelect.disabled = !can;
  enhanceNow = mode;
  $<HTMLElement>('dlss5Box').hidden = mode !== 'dlss5';
  paintEnhanceNote();
}
function paintEnhanceNote(): void {
  for (const option of enhanceSelect.options) option.textContent = t(option.dataset.en ?? '');
  const n = player instanceof VideoPlayer ? player.output?.note : null;
  const mode = player instanceof VideoPlayer ? player.output?.mode : undefined;
  $<HTMLElement>('enhanceNote').textContent = !n
    ? ''
    : mode === 'video'
      ? t('{w}x{h} into a video element; any upscaling is the browser\'s and does not show here', { w: n.inW, h: n.inH })
      : t('{w}x{h} to {ow}x{oh}, {ms} ms a frame on this thread', { w: n.inW, h: n.inH, ow: n.outW, oh: n.outH, ms: n.ms.toFixed(2) });
}
onLang(paintEnhanceNote);
{
  let saved = '';
  try {
    saved = localStorage.getItem('gtp.enhance') ?? '';
  } catch {
    /* storage may be unavailable */
  }
  applyEnhance(parseEnhance(params.get('enhance') ?? saved));
}
enhanceSelect.addEventListener('change', () => {
  const wanted = parseEnhance(enhanceSelect.value);
  // Said, not forbidden: the browser may know less about the PC than its owner does.
  if (wanted === 'dlss5' && checkPc().fit === 'no') toast(t(checkPc().say, { gpu: checkPc().gpu }), 'warn', 9000);
  applyEnhance(wanted);
  if (enhanceNow === 'dlss5') void turnOnDlss5();
  try {
    localStorage.setItem('gtp.enhance', enhanceSelect.value);
  } catch {
    /* not remembered, that is all */
  }
});
setInterval(paintEnhanceNote, 1000);

// The NeuralScreen guide says whether this PC can run it: looked at once, when the guide is first opened (it makes a
// small WebGL context to ask the card's name).
let pcCheck: PcCheck | null = null;
const checkPc = (): PcCheck => (pcCheck ??= neuralScreenCheck(platformOfThisDevice(), rendererOfThisDevice()));
function paintPcCheck(): void {
  if (!pcCheck) return;
  const el = $<HTMLElement>('nsFit');
  el.textContent = t(pcCheck.say, { gpu: pcCheck.gpu });
  el.dataset.fit = pcCheck.fit;
}
$<HTMLDetailsElement>('nsGuide').addEventListener('toggle', () => {
  if (!$<HTMLDetailsElement>('nsGuide').open) return;
  checkPc();
  paintPcCheck();
});
onLang(paintPcCheck);

// "DLSS 5" in the list (dlss5.ts): choosing it, or its button, starts NeuralScreen beside the page. Never by itself, not when
// the page opens and not on Connect: a NeuralScreen that runs already answers a second start with its menu, which takes the
// mouse and the keyboard, over the game.
let dlss5Say: string = N_('DLSS 5 comes from NeuralScreen, which runs beside this page. Press Start if it is not running.');
const paintDlss5 = (): void => void ($<HTMLElement>('dlss5Note').textContent = t(dlss5Say));
async function turnOnDlss5(): Promise<void> {
  dlss5Say = N_('Starting NeuralScreen. If the browser asks, allow it.');
  paintDlss5();
  if (await startNeuralScreen()) {
    dlss5Say = N_('When NeuralScreen has opened, close its menu with Num2 (Num Lock on) and go full screen here (F): it works on the whole screen. Num1 turns DLSS 5 ("NR" in its menu) on and off, to compare.');
  } else {
    dlss5Say = N_('Nothing seen yet; NeuralScreen can take some seconds. If it opens, close its menu with Num2 and go full screen here (F). If it does not, this PC is not set up yet: follow the steps below once, then press Start.');
    $<HTMLDetailsElement>('nsGuide').open = true;
  }
  paintDlss5();
}
$<HTMLButtonElement>('dlss5Start').addEventListener('click', () => void turnOnDlss5());
$<HTMLButtonElement>('nsSetup').addEventListener('click', saveSetupFile);
onLang(paintDlss5);
paintDlss5();

/** Hitches the viewer saw since connecting. */
let hitchesSeen = 0;
/** For the touch menu's word: the hitches of the last seconds, and whether a picture has come since connecting. */
const touchHitches = new Series(10);
let touchSawFrame = false;
// ---------------------------------------------------------------- playing by touch (a phone)
const touchToggle = $<HTMLInputElement>('touchToggle');
const touch = mountTouch($<HTMLElement>('touchLayer'), {
  onDisconnect: () => client.disconnect(),
  onFullscreen: () => document.dispatchEvent(new CustomEvent('gtp:toggle-fullscreen')),
  sound: {
    isOn: () => soundToggle.checked,
    set: (on) => {
      soundToggle.checked = on;
      soundToggle.dispatchEvent(new Event('change'));
    },
    note: () => soundNote(),
  },
  onHide: () => {
    touchToggle.checked = false;
    touchToggle.dispatchEvent(new Event('change'));
  },
});
{
  let saved = '';
  try {
    saved = localStorage.getItem('gtp.touch') ?? '';
  } catch {
    /* storage may be unavailable */
  }
  touchToggle.checked = saved === '1' || (saved === '' && prefersTouch());
}
/** The touch controls are up exactly while they are wanted and there is a console's picture to play on. */
function applyTouch(): void {
  touch.show(touchToggle.checked && mode === 'console' && sessionActive(client.state));
}
touchToggle.addEventListener('change', () => {
  try {
    localStorage.setItem('gtp.touch', touchToggle.checked ? '1' : '0');
  } catch {
    /* not remembered */
  }
  applyTouch();
});

// A hidden tab is not being watched: do not decode for it and do not count what the browser does to it as hitches.
document.addEventListener('visibilitychange', () => {
  player.setVisible(!document.hidden);
  audio.setVisible(!document.hidden);
  if (document.hidden) engine.releaseAll();
});
// The sound is held back as long as a frame of the picture takes from arriving to being seen (audioTargetMs), so that
// the two stay together. The pacing delay can drop at once (when input starts), so this follows it four times a second;
// the player reaches a new target while it plays.
const typicalDecode = new TypicalDecode();
const followPicture = (): void => {
  audio.setTargetDelayMs(audioTargetMs({ pacingMs: player.playout.delayMs, decodeMs: typicalDecode.ms, refreshMs: player.refreshMs, ...audio.outputLatency }));
};
setInterval(followPicture, 250);
setInterval(() => {
  const sample = player.meter.take();
  typicalDecode.push(sample.decodeMaxMs);
  lastSample = sample;
  followPicture();
  if (document.hidden) return;
  showSoundNote();
  if (mode !== 'console' || client.state !== 'ready') return;
  hitchesSeen += sample.hitches;
  skippedSeen += sample.skipped;
  const delay = player.playout.delayMs;
  // The touch menu leads with one plain word (as the signal indicator over the picture judges it), the numbers after it.
  touchHitches.push(sample.hitches);
  if (client.fpsIn > 0) touchSawFrame = true;
  const quality = rateConnection({ fps: client.fpsIn, wantFps: QUALITY_PRESETS[chosenQuality().preset as QualityPreset]?.fps ?? 0, rttMs: client.rttMs, hitchesLast10s: touchHitches.sumLast(10) });
  const line = touchStatus({ quality, sawFrame: touchSawFrame, fps: client.fpsIn, kbps: client.kbpsIn, delayMs: delay, hitches: hitchesSeen });
  touch.setStatus(line.word, line.detail);
  $<HTMLElement>('cBuffer').textContent = player.playout.mode === 'immediate' ? t('0 ms (late frames up to {ms} ms)', { ms: player.playout.worstLateMs.toFixed(0) }) : `${delay.toFixed(0)} ms`;
  $<HTMLElement>('cHitch').textContent = t('{count}', { count: hitchesSeen });
  // The same numbers for the signal indicator and the charts over the picture (player-ui.ts).
  document.dispatchEvent(new CustomEvent('gtp:stats', { detail: { fps: client.fpsIn, kbps: client.kbpsIn, rttMs: client.rttMs, latencyMs: client.inputLatencyMs, delayMs: delay, hitches: sample.hitches, hitchesTotal: hitchesSeen } }));
  if (sample.shown === 0 && sample.underruns === 0) return;
  // The bridge keeps these next to its own measurements (GET /api/stream/stats), so a study sees both ends.
  client.sendJson({
    type: 'display', mode: player.playout.mode, delayMs: Math.round(delay * 10) / 10, intervalMs: Math.round(player.playout.intervalMs * 1000) / 1000,
    worstLateMs: Math.round(player.playout.worstLateMs * 10) / 10, waiting: player.waiting, rttMs: Math.round(client.rttMs), sound: audio.stats.state, ...sample,
  });
}, 1000);
$<HTMLButtonElement>('bridgeDisconnect').addEventListener('click', () => client.disconnect());
// The page is going away (closed, loaded again, another address): that is a goodbye, so the bridge lets the console go at
// once instead of keeping the session for a page that will not come back. A phone that only switches apps does not get here.
window.addEventListener('pagehide', () => {
  if (client.state !== 'idle' && client.state !== 'closed') client.disconnect();
});

// ---------------------------------------------------------------- profiles: one per game, kept in this browser
//
// The profile in use for the console is remembered as it is changed (so a reload loses nothing), and can be saved
// under a name: one per game. The test beds use their own presets and do not touch either.

const STORE_PROFILES = 'gtp.profiles';
const STORE_WORKING = 'gtp.profile.working';
/** The key layout a person made by hand, remembered while a ready-made one is in use (key-style.ts). */
const STORE_CUSTOM = 'gtp.keys.custom';

function readStore<T>(key: string, fallback: T): T {
  try {
    const text = localStorage.getItem(key);
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeStore(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage may be unavailable: the profile then lives until the page is closed */
  }
}
/** Saved profiles by name. Anything that is not a valid profile any more is left out. */
function savedProfiles(): Record<string, Profile> {
  const out: Record<string, Profile> = {};
  for (const [name, raw] of Object.entries(readStore<Record<string, unknown>>(STORE_PROFILES, {}))) {
    const checked = validateProfile(raw);
    if (checked.ok) out[name] = checked.profile;
  }
  return out;
}
function workingProfile(): Profile | null {
  const checked = validateProfile(readStore<unknown>(STORE_WORKING, null));
  return checked.ok ? checked.profile : null;
}

/** Layers that came from a file or a server, checked as the layers of a profile (which is what they are); null when they are not. */
function checkedLayers(raw: unknown): Profile['layers'] | null {
  if (!Array.isArray(raw)) return null;
  const checked = validateProfile({ ...defaultProfile(), layers: raw });
  return checked.ok ? checked.profile.layers : null;
}
let customLayers: Profile['layers'] | null = checkedLayers(readStore<unknown>(STORE_CUSTOM, null));

const profilePick = $<HTMLSelectElement>('profilePick');
const profileName = $<HTMLInputElement>('profileName');
function renderProfilePick(): void {
  profilePick.textContent = '';
  const first = document.createElement('option');
  first.value = '';
  first.textContent = t('Choose…');
  profilePick.append(first);
  const presets = document.createElement('optgroup');
  presets.label = t('Start from scratch');
  for (const p of PRESETS) {
    const o = document.createElement('option');
    o.value = `preset:${p.id}`;
    o.textContent = t(p.name);
    presets.append(o);
  }
  profilePick.append(presets);
  const names = Object.keys(savedProfiles()).sort((a, b) => a.localeCompare(b));
  if (names.length) {
    const mine = document.createElement('optgroup');
    mine.label = t('Saved profiles');
    for (const name of names) {
      const o = document.createElement('option');
      o.value = `saved:${name}`;
      o.textContent = name;
      mine.append(o);
    }
    profilePick.append(mine);
  }
}
/** Switch to another profile as a whole: nothing held or switched on carries over. */
function useProfile(next: Profile): void {
  applyProfile(next);
  engine.releaseAll();
  engine.clearLatched();
  syncControls();
}
profilePick.addEventListener('change', () => {
  const v = profilePick.value;
  profilePick.value = '';
  if (v.startsWith('preset:')) {
    const preset = PRESETS.find((p) => p.id === v.slice(7));
    if (!preset) return;
    useProfile(preset.make());
    message(() => t('Loaded the layout "{name}".', { name: t(preset.name) }), 'ok');
  } else if (v.startsWith('saved:')) {
    const saved = savedProfiles()[v.slice(6)];
    if (!saved) return;
    useProfile(saved);
    const savedName = v.slice(6);
    message(() => t('Loaded the profile "{name}".', { name: savedName }), 'ok');
  }
});
$<HTMLButtonElement>('profileSave').addEventListener('click', () => {
  const name = profileName.value.trim();
  if (!name) return message(() => t('Type a name to save under (usually the game name).'), 'error');
  profile.game.name = name;
  // Saved while the console runs a game: the profile is that game's, and is chosen by itself when it runs again.
  const game = runningTitle;
  if (game) profile.game.id = game.id;
  writeStore(STORE_PROFILES, claimTitle(savedProfiles(), name, profile));
  applyProfile(profile);
  syncControls();
  renderProfilePick();
  if (game) message(() => t('Saved as "{name}" for {game}: it is used by itself whenever {game} is running. It is kept in this browser.', { name, game: game.name }), 'ok');
  else message(() => t('Saved as "{name}". It is kept in this browser.', { name }), 'ok');
});

/** The game the console says it is running (ps5.ts asks it), or null while none is known. */
let runningTitle: RunningTitle | null = null;
/** The game the profile was last chosen for: a person who picks another profile while it runs is not overruled. */
let titleChosenFor = '';
/**
 * The console `mac` runs `title` now (null: nothing, or not known). When that is a game the page has not seen running yet
 * and a saved profile is for it, that profile is used, and a toast says so. Needs a real PS5 to confirm that the console
 * says which game it runs while it is streaming (game-profile.ts).
 */
export function noteRunningTitle(mac: string, title: RunningTitle | null): void {
  if (consoleMac && mac !== consoleMac) return;
  runningTitle = title;
  if (!title || mode !== 'console' || title.id === titleChosenFor) return;
  titleChosenFor = title.id;
  // Only once the account's own settings are here: they are put in force when they come, and would undo the choice.
  void settingsPulled.then(() => {
    if (runningTitle?.id !== title.id || mode !== 'console') return;
    const saved = savedProfiles();
    const name = profileForTitle(saved, title.id);
    if (!name || profile.game.id === title.id) return;
    useProfile(saved[name]!);
    toast(t('Switched to the profile "{profile}" for {game}', { profile: name, game: title.name }), 'ok');
    message(() => t('Switched to the profile "{profile}" for {game}', { profile: name, game: title.name }), 'ok');
  });
}
$<HTMLButtonElement>('profileDelete').addEventListener('click', () => {
  const name = profileName.value.trim();
  const all = savedProfiles();
  if (!(name in all)) return message(() => t('There is no saved profile called "{name}".', { name }), 'error');
  delete all[name];
  writeStore(STORE_PROFILES, all);
  renderProfilePick();
  message(() => t('Deleted the profile "{name}". The layout in use is unchanged.', { name }), 'ok');
});
renderProfilePick();
onLang(renderProfilePick);

// The key layout editor (Settings → Keys) and the layout shown next to the picture.
const keymapHost = {
  getProfile: (): Profile => profile,
  setProfile: (next: Profile): void => {
    applyProfile(next);
    syncControls();
  },
  say: (text: string, kind: 'ok' | 'error'): void => message(text, kind),
};
const keymap = mountKeymap($<HTMLElement>('keymap'), keymapHost);
function renderLegend(): void {
  $<HTMLElement>('keysName').textContent = `· ${profile.game.name}`;
  // The layout drawn as a pad, twice: in the key layout panel, and in the guide that stays in sight while playing (under the
  // picture, above it in full screen).
  // The keys as they are now: a layer that a key switched on (driving) replaces some of them, and the guide follows.
  const on = engine.latchedLayers;
  drawnLayers = on.join('+');
  renderPadMap($<HTMLElement>('keysList'), profile, on);
  renderPadMap($<HTMLElement>('keyGuideList'), profile, on);
  padLights.redrawn();
}
/** The drawn pads light up what is pressed now (the frame below feeds it). */
const padLights = new PadLights(() => [$<HTMLElement>('keysList'), $<HTMLElement>('keyGuideList')]);
let drawnLayers = '';
// Getting into a car switches the keys: looked at a few times a second, which is soon enough for a guide and costs nothing.
setInterval(() => {
  if (mode === 'console' && engine.latchedLayers.join('+') !== drawnLayers) renderLegend();
}, 250);
// The names of the keys and the buttons are words (padGuide): a change of language draws them again.
onLang(renderLegend);

// ---------------------------------------------------------------- the settings follow the person, not the browser
//
// The profile in use and the layout made by hand are kept on the bridge under the name of whoever is logged in (GET and
// PUT /api/settings), so that the next day, or on another computer, the page starts with them. The browser's own copy stays:
// it is what is used when the bridge cannot be asked (not logged in yet, an old bridge).
//
// The account's copy wins when the page opens. Nothing is sent before that answer has come: otherwise a browser that
// was last used a month ago would overwrite the account's settings with its own on the first change.

/** Where the settings are kept, for the line in the panel: not known yet, with the account, or in this browser only. */
let settingsKept: 'unknown' | 'account' | 'browser' = 'unknown';
let settingsAsked = false;
let pushTimer: ReturnType<typeof setTimeout> | undefined;
const saidKept = (where: 'account' | 'browser'): void => {
  settingsKept = where;
  document.dispatchEvent(new CustomEvent('gtp:settings'));
};
function pushSettings(): void {
  if (!settingsAsked) return;
  clearTimeout(pushTimer);
  // A slider being dragged changes the profile many times a second: send once it has settled.
  pushTimer = setTimeout(() => {
    void api('PUT', '/api/settings', { profile, customLayers })
      .then((r) => saidKept(r.ok ? 'account' : 'browser'))
      .catch(() => saidKept('browser'));
  }, 1000);
}
async function pullSettings(): Promise<void> {
  try {
    const r = await api('GET', '/api/settings');
    if (!r.ok) return saidKept('browser');
    const kept = r.data.settings as { profile?: unknown; customLayers?: unknown } | null;
    const checked = kept ? validateProfile(kept.profile) : null;
    if (kept && checked?.ok) {
      customLayers = checkedLayers(kept.customLayers);
      writeStore(STORE_CUSTOM, customLayers);
      if (mode === 'console') useProfile(checked.profile);
      else writeStore(STORE_WORKING, checked.profile);
    }
    settingsAsked = true;
    saidKept('account');
    // Nothing kept yet (the first time with this account): what this browser has becomes the account's.
    if (!checked?.ok) pushSettings();
  } catch {
    saidKept('browser');
  }
}

/** The choice of key layout beside the mouse feel (player-ui.ts draws it): the layout for GTA VI, the general one, a person's own. */
export const keyLayout = {
  style: (): KeyStyle => styleOf(profile),
  choose(style: KeyStyle): void {
    const next = chooseStyle(profile, style, customLayers);
    customLayers = next.custom;
    writeStore(STORE_CUSTOM, customLayers);
    useProfile(next.profile);
  },
  /** The editor of Settings → Keys, a second time, for changing a key without leaving the game. */
  mountEditor: (root: HTMLElement): { refresh(): void } => mountKeymap(root, keymapHost),
  get kept(): 'unknown' | 'account' | 'browser' {
    return settingsKept;
  },
};

let refreshQueued = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
onProfileChanged = () => {
  profileName.value = profile.game.name;
  // The touch stick starts just above the dead zone the profile says the game has (src/engine/touchpad.ts).
  touch.pad.options.minOutput = stickStart(profile.inGame.innerDeadzone);
  // The settings for the keys and for the mouse say which profile they change (it is chosen on another page of the settings).
  for (const b of document.querySelectorAll<HTMLElement>('.profile-now')) b.textContent = profile.game.name;
  document.dispatchEvent(new CustomEvent('gtp:profile'));
  // A slider being dragged changes the profile many times a second: redraw once per frame, save once it settles.
  if (!refreshQueued) {
    refreshQueued = true;
    requestAnimationFrame(() => {
      refreshQueued = false;
      keymap.refresh();
      renderLegend();
    });
  }
  if (mode === 'console') {
    // A layout that is neither of the ready-made ones is the person's own: remembered, so that trying another costs nothing.
    if (styleOf(profile) === 'custom') {
      customLayers = JSON.parse(JSON.stringify(profile.layers)) as Profile['layers'];
      writeStore(STORE_CUSTOM, customLayers);
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => writeStore(STORE_WORKING, profile), 300);
    pushSettings();
  }
};
// On the console, start with the profile that was in use last time.
if (mode === 'console') {
  const last = workingProfile();
  if (last) applyProfile(last);
}
onProfileChanged();
const settingsPulled = pullSettings();

// A profile sent as a link (#profile=…, profile-link.ts). The address is cleaned at once, before the shell reads it for the
// view and so that a reload does not ask again; the profile is offered once the account's own settings have come (else
// they would replace it a moment after it was taken). Someone else's data: checked like a file, and only used when asked.
// A link pasted into a tab that already shows the page only changes the hash: that is caught too.
function offerLinkedProfile(): void {
  const payload = profileFromHash(location.hash);
  if (!payload) return;
  history.replaceState(null, '', location.pathname + location.search);
  void Promise.all([decodeProfileLink(payload), settingsPulled]).then(([r]) => {
    if (!r.ok) return toast(t('The profile in this link cannot be used: {why}', { why: r.errors.slice(0, 2).join(' / ') }), 'warn');
    const name = r.profile.game.name;
    toastOffer(
      t('This link carries the key and mouse profile "{name}". Use it instead of the one in use?', { name }),
      t('Use it'),
      () => {
        useProfile(r.profile);
        message(() => t('Using the profile "{name}" from a link. Save it under a name to keep it beside your own.', { name }), 'ok');
        toast(t('Using the profile "{name}".', { name }), 'ok');
      },
      30_000,
    );
  });
}
offerLinkedProfile();
window.addEventListener('hashchange', offerLinkedProfile);
$<HTMLButtonElement>('profileShare').addEventListener('click', () => {
  void profileLink(profile, location).then(async (link) => {
    try {
      await navigator.clipboard.writeText(link);
      message(() => t('Link copied. Whoever opens it is asked whether to use this profile.'), 'ok');
    } catch {
      // No clipboard (an address without https, or refused): the link is shown to be copied by hand.
      message(() => t('Copy this link: {link}', { link }), 'ok');
    }
  });
});

// ---------------------------------------------------------------- the numbers over the picture (web/stats-overlay.ts)
//
// Gathered here, shown by player-ui.ts (F2). Whether the graphics card decodes the stream is asked once per codec; when
// it does not, the page says so once, since software decoding is what makes a high quality stutter (stream-research.md 5).
const hardwareDecode = new HardwareDecode();
let streamCodec = '';
let streamHardware: boolean | null = null;
let toldSoftware = false;
let lastSample: DisplaySample | null = null;
let skippedSeen = 0;
function noteCodec(header: VideoHeader, payload: Uint8Array): void {
  if (!header.key || (header.codec !== CODEC.H264 && header.codec !== CODEC.HEVC)) return;
  const codec = header.codec === CODEC.H264 ? findSpsCodec(payload) : findHevcCodec(payload, hevcHere ?? 'hev1');
  if (!codec || codec === streamCodec) return;
  streamCodec = codec;
  streamHardware = null;
  void hardwareDecode.ask(codec).then((hw) => {
    if (codec !== streamCodec) return;
    streamHardware = hw;
    if (hw === false && !toldSoftware) {
      toldSoftware = true;
      toast(t('This browser decodes the picture without the graphics card, which can stutter at a high quality. If it does, choose a lower quality.'), 'warn', 8000);
    }
  });
}
export const streamStats = {
  snapshot(): OverlaySnapshot {
    const rtc = client.serverStats.rtc as { resent?: number; givenUp?: number } | undefined;
    const c = client.serverStats.console as OverlaySnapshot['console'] | undefined;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      width: player.width, height: player.height, fpsShown: lastSample?.shown ?? 0, fpsIn: client.fpsIn, kbps: client.kbpsIn,
      codec: streamCodec, hardware: streamHardware, decodeMs: typicalDecode.ms, decodeMaxMs: lastSample?.decodeMaxMs ?? 0,
      delayMs: player.playout.delayMs, skipped: lastSample?.skipped ?? 0, hitches: lastSample?.hitches ?? 0, skippedTotal: skippedSeen, hitchesTotal: hitchesSeen,
      rttMs: client.rttMs, transport: client.transport, resent: num(rtc?.resent), givenUp: num(rtc?.givenUp), partsLost: client.partsLost,
      bridgeDropped: num(client.serverStats.dropped),
      console: c && typeof c === 'object' ? { framesLost: num(c.framesLost), fecRecovered: num(c.fecRecovered), idrRequests: num(c.idrRequests), unitsLost: num(c.unitsLost), unitsReceived: num(c.unitsReceived) } : null,
    };
  },
};

client.onVideo = (header, payload) => {
  noteCodec(header, payload);
  player.push(header, payload);
};
client.onAudioInfo = (info) => void audio.start(info);
client.onAudio = (lost, payload) => audio.push(lost, payload);

// Measuring the game's response to the right stick from its picture (the panel is in the settings).
mountConsoleCalibration({
  canvas: picture,
  setStickOverride: (stick) => {
    calibStick = stick;
    if (stick) engine.releaseAll();
  },
  onFrameDrawn: (listener) => {
    player.onFrame = () => listener();
  },
  ready: () => mode === 'console' && client.state === 'ready',
  profile: () => profile,
  changed: () => {
    applyProfile(profile);
    refreshJson();
    syncControls();
  },
});
player.onNeedKeyframe = () => client.requestKeyframe();
client.onVideoLost = () => player.lost();
/** Which way the picture comes, and over UDP how much had to be sent again or was given up. */
const paintPath = (): void => {
  const rtc = client.serverStats.rtc as { resent?: number; givenUp?: number } | undefined;
  $<HTMLElement>('cPath').textContent =
    client.state !== 'ready' ? '-' : client.transport === 'udp' ? t('UDP (WebRTC) · sent again {resent} · pictures given up {lost}', { resent: rtc?.resent ?? 0, lost: client.partsLost }) : t('TCP (WebSocket)');
};
onLang(paintPath);
const paintLatency = (): void => {
  $<HTMLElement>('cLatency').textContent = client.inputLatencyMs > 0 ? t('{ms} ms (median)', { ms: client.inputLatencyMs.toFixed(0) }) : '-';
};
onLang(paintLatency);
client.onChange = () => {
  $<HTMLElement>('cStatus').textContent = client.state === 'resuming' ? t('Reconnecting…') : `${client.state}${client.detail ? ` · ${client.detail}` : ''}`;
  $<HTMLElement>('cRate').textContent = client.state === 'ready' ? `${client.fpsIn} fps / ${client.kbpsIn} kbps` : '-';
  $<HTMLElement>('cRtt').textContent = client.rttMs > 0 ? `${client.rttMs.toFixed(1)} ms` : '-';
  paintPath();
  paintLatency();
  document.dispatchEvent(new CustomEvent('gtp:link', { detail: { state: client.state, detail: client.detail, link: String(client.serverStats.link ?? ''), holder: client.holder } }));
  applyTouch();
  if (client.state !== 'ready') rumble.stop(); // no console to say "stop" any more
};

$<HTMLSelectElement>('gameMode').addEventListener('change', (e) => setMode((e.target as HTMLSelectElement).value as Mode, true));

$<HTMLButtonElement>('applyJson').addEventListener('click', () => {
  const result = parseProfileText($<HTMLTextAreaElement>('profileJson').value);
  if (!result.ok) {
    message(result.errors.slice(0, 4).join(' / '), 'error');
    return;
  }
  applyProfile(result.profile);
  syncControls();
  message(() => t('Profile applied.'), 'ok');
});

$<HTMLButtonElement>('resetProfile').addEventListener('click', () => {
  applyProfile(presetProfile(mode));
  engine.releaseAll();
  engine.clearLatched();
  syncControls();
  message(() => t('Back to the default layout.'), 'ok');
});

$<HTMLButtonElement>('autoCalibrate').addEventListener('click', () => {
  const make: GameFactory = mode === 'fps' ? () => new FpsGame({ ...fps.settings }) : () => new TpsGame({ ...tps.settings });
  const m = measureCalibration(make);
  applyMeasuredCalibration(profile, m);
  applyProfile(profile);
  syncControls();
  const edge = m.horizontal.find((p) => p[0] > 0 && p[1] === 0)?.[0];
  const done = { edge: edge === undefined ? '0' : edge.toFixed(3), rate: m.fullStickRate.toFixed(0), ratio: m.verticalRateRatio.toFixed(2), aim: m.aimLookScale.toFixed(2), points: m.horizontal.length };
  message(
    () =>
      m.deadzoneShape === 'radial'
        ? t('Calibration done: dead zone edge {edge}, max {rate}°/s, vertical ratio {ratio}, round shape, aim scale {aim}, table of {points} points', done)
        : t('Calibration done: dead zone edge {edge}, max {rate}°/s, vertical ratio {ratio}, per-axis shape, aim scale {aim}, table of {points} points', done),
    'ok',
  );
  resetMeasure();
});

$<HTMLButtonElement>('resetMeasure').addEventListener('click', resetMeasure);
$<HTMLButtonElement>('resetGame').addEventListener('click', () => {
  active().reset();
  resetMeasure();
});
$<HTMLButtonElement>('clearLatch').addEventListener('click', () => engine.clearLatched());

// ---------------------------------------------------------------- input

const isLocked = (): boolean => document.pointerLockElement === view;
const isActive = (): boolean => isLocked() || document.activeElement === view;

async function lockPointer(): Promise<void> {
  view.focus();
  try {
    // Ask for raw, unaccelerated movement where the browser supports it.
    await (view as unknown as { requestPointerLock(o?: object): Promise<void> | void }).requestPointerLock({
      unadjustedMovement: true,
    });
    lockNote = N_('Locked (raw input granted)');
  } catch {
    try {
      await (view.requestPointerLock() as unknown);
      lockNote = N_('Locked (ordinary input: raw input not supported or refused)');
    } catch {
      lockNote = N_('Lock failed');
    }
  }
}

view.addEventListener('click', () => {
  if (!isLocked()) void lockPointer();
});

document.addEventListener('pointerlockchange', () => {
  rawGate.reset();
  if (!isLocked()) {
    engine.releaseAll();
    lockNote = N_('Released');
    // Esc means "stop sending my keys": without this the canvas would keep the keyboard, and the page's own shortcuts
    // (F for full screen, M for mute ...) would be eaten as game keys.
    if (document.activeElement === view) view.blur();
  }
});

/**
 * What the controls over the picture (player-ui.ts) need from here: the canvas, the mouse lock, the volume, the sound
 * as a stream for a clip. The rest of the input stays in this file.
 */
export const stage = {
  canvas: view,
  /** Where the console's picture is. The same canvas, unless a worker draws the picture (`overlay`). */
  picture,
  get locked(): boolean {
    return isLocked();
  },
  /** How many of the console's frames have been decoded since the page opened: the box over the picture waits for one (ps5.ts). */
  get frames(): number {
    return player.decoded;
  },
  lock: (): Promise<void> => lockPointer(),
  unlock: (): void => document.exitPointerLock(),
  setVolume: (v: number): void => audio.setVolume(v),
  captureAudio: (): MediaStream | null => audio.captureStream() as MediaStream | null,
};

/**
 * The few mouse settings that are tried while playing (the panel and the keys in player-ui.ts). Everything goes through
 * the profile, so the settings page, the saved profile and these controls always show the same numbers.
 */
export const mouseFeel = {
  /** What the engine believes about how the game answers a stick (a measured table makes the three numbers a rough guide only). */
  game(): { name: string; innerDeadzone: number; maxTurnRateAtFullStick: number; responseCurve: number; measured: boolean } {
    const g = profile.inGame;
    return { name: profile.game.name, innerDeadzone: g.innerDeadzone, maxTurnRateAtFullStick: g.maxTurnRateAtFullStick, responseCurve: g.responseCurve, measured: profile.calibration.horizontal !== null };
  },
  read(): Feel {
    const m = profile.mouse;
    return { degPerCount: m.degPerCount, smoothingMs: m.smoothingMs, smoothingFadeRate: m.smoothingFadeRate, carryMs: m.carryMs, curve: m.curve };
  },
  set(part: Partial<Feel>): void {
    const m = profile.mouse;
    const within = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
    if (part.degPerCount !== undefined) m.degPerCount = within(part.degPerCount, SENSITIVITY_MIN, SENSITIVITY_MAX);
    if (part.smoothingMs !== undefined) m.smoothingMs = within(part.smoothingMs, 0, 200);
    if (part.smoothingFadeRate !== undefined) m.smoothingFadeRate = within(part.smoothingFadeRate, 0, 2000);
    if (part.carryMs !== undefined) m.carryMs = within(part.carryMs, 0, 2000);
    if (part.curve !== undefined) m.curve = within(part.curve, 0.5, 3);
    applyProfile(profile);
    syncControls();
  },
};

window.addEventListener('blur', () => engine.releaseAll());

window.addEventListener('keydown', (e) => {
  if (!isActive()) return;
  if (e.code === 'Escape') return; // let the browser release the pointer lock
  // While the game has the keyboard, a key is the game's alone: the browser must not act on it as well. This comes before
  // anything else, because a key that is held arrives again and again (`repeat`), and the engine wants only the first: when
  // the repeats were let through untouched, holding Tab (the map) walked the browser's focus off the picture, Space
  // scrolled the page, Backspace went back.
  e.preventDefault();
  if (calibStick || e.repeat) return;
  engine.keyDown(e.code);
});

window.addEventListener('keyup', (e) => {
  // A key that went down for the game comes up for the game, wherever the focus is by then (nothing happens for a key the
  // engine does not hold): held W stayed held when the focus had moved to a button of the page before the finger lifted.
  engine.keyUp(e.code);
  if (isActive()) e.preventDefault();
});
// The picture had the keyboard without the mouse lock and the focus went elsewhere in the page (the window's own blur is
// above): the keys' ups may never be seen, so everything is let go.
view.addEventListener('blur', () => engine.releaseAll());

// The mouse reaches the page twice: at once as `pointerrawupdate` (secure pages in Chrome and its relatives), and about a
// frame later, summed, as `mousemove`. The first is up to a frame sooner, so it is used where it comes; see RawMouseGate.
const rawGate = new RawMouseGate();
window.addEventListener('pointerrawupdate', (e) => {
  const p = e as PointerEvent;
  if (p.pointerType !== 'mouse' || !isLocked()) return;
  rawGate.raw(performance.now());
  feedMouse(p.movementX, p.movementY);
});
document.addEventListener('mousemove', (e) => {
  if (isLocked() && rawGate.ordinary(performance.now())) feedMouse(e.movementX, e.movementY);
});

document.addEventListener('mousedown', (e) => {
  if (calibStick || !isLocked()) return;
  engine.mouseButton(e.button, true);
  e.preventDefault();
});

document.addEventListener('mouseup', (e) => {
  if (!isLocked()) return;
  engine.mouseButton(e.button, false);
  e.preventDefault();
});

document.addEventListener('contextmenu', (e) => {
  if (isLocked()) e.preventDefault();
});

// The side buttons of a mouse go back and forward in the browser on the click that follows the release.
document.addEventListener('auxclick', (e) => {
  if (isLocked()) e.preventDefault();
});

document.addEventListener(
  'wheel',
  (e) => {
    if (calibStick || !isLocked()) return;
    engine.wheel(e.deltaY);
    e.preventDefault();
  },
  { passive: false },
);

// ---------------------------------------------------------------- pad drawing

const css = (name: string): string => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function ring(cx: number, cy: number, r: number, dash: number[], color: string, width = 1): void {
  ctx.setLineDash(dash);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
}

function stick(cx: number, cy: number, x: number, y: number, label: string, capped: boolean, withRings: boolean): void {
  const r = 100;
  ring(cx, cy, r, [], css('--line'), 2);
  if (withRings) {
    ring(cx, cy, r * active().settings.innerDeadzone, [4, 4], css('--muted'));
    if (profile.mouse.maxDeflection < 1) ring(cx, cy, r * profile.mouse.maxDeflection, [6, 3], css('--accent'), 2);
  }
  ctx.strokeStyle = css('--line');
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx - r, cy);
  ctx.lineTo(cx + r, cy);
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx, cy + r);
  ctx.stroke();
  ctx.fillStyle = withRings && capped ? css('--warn') : css('--accent');
  ctx.beginPath();
  ctx.arc(cx + x * r, cy + y * r, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = css('--muted');
  ctx.font = '13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(label, cx, cy + r + 22);
}

function bar(x: number, y: number, w: number, value: number, label: string): void {
  ctx.fillStyle = css('--line');
  ctx.fillRect(x, y, w, 14);
  ctx.fillStyle = css('--accent');
  ctx.fillRect(x, y, (w * value) / 255, 14);
  ctx.fillStyle = css('--muted');
  ctx.font = '12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`${label} ${value}`, x, y - 4);
}

function drawPad(): void {
  const diag = engine.diagnostics;
  ctx.clearRect(0, 0, padCanvas.width, padCanvas.height);

  bar(40, 28, 200, state.l2, t('L2 (right click)'));
  bar(520, 28, 200, state.r2, t('R2 (left click)'));
  stick(150, 190, state.leftX, state.leftY, t('Left stick (WASD)'), false, false);
  stick(610, 190, state.rightX, state.rightY, t('Right stick (mouse)'), diag.capped, true);

  ctx.font = '12px system-ui, sans-serif';
  ctx.textAlign = 'center';
  BUTTON_NAMES.forEach((name, i) => {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x = 290 + col * 52;
    const y = 90 + row * 36;
    const on = (state.buttons & BUTTON[name]) !== 0;
    ctx.fillStyle = on ? css('--accent') : css('--line');
    ctx.fillRect(x, y, 46, 26);
    ctx.fillStyle = on ? '#ffffff' : css('--muted');
    ctx.fillText(name.replace('dpad_', 'd-'), x + 23, y + 17);
  });
}

function updateReadout(): void {
  const diag = engine.diagnostics;
  const g = active();
  const limit = profile.mouse.maxTurnRate;
  const speed = Math.hypot(diag.rateX, diag.rateY);
  const turned = g.yawTotal - yawMark;
  const expected = profile.mouse.degPerCount;
  $<HTMLElement>('mCounts').textContent = `${measureCounts.toFixed(0)} counts`;
  $<HTMLElement>('mTurned').textContent = mode === 'console' ? t('(not measurable on the console)') : `${turned.toFixed(1)}°`;
  if (mode === 'console') {
    $<HTMLElement>('mRatio').textContent = '-';
    $<HTMLElement>('mExpected').textContent = `${expected.toFixed(4)}`;
  } else if (Math.abs(measureCounts) >= 20) {
    const ratio = turned / measureCounts;
    const error = (ratio / expected - 1) * 100;
    $<HTMLElement>('mRatio').textContent = ratio.toFixed(4);
    $<HTMLElement>('mExpected').textContent = `${expected.toFixed(4)} (${error >= 0 ? '+' : ''}${error.toFixed(1)}%)`;
  } else {
    $<HTMLElement>('mRatio').textContent = '-';
    $<HTMLElement>('mExpected').textContent = t('{value} (waiting for measurement)', { value: expected.toFixed(4) });
  }
  $<HTMLElement>('rRate').textContent = `${diag.rateX.toFixed(0)} / ${diag.rateY.toFixed(0)} °/s`;
  $<HTMLElement>('rUse').textContent = `${Math.min(999, (speed / limit) * 100).toFixed(0)}%`;
  $<HTMLElement>('rCap').innerHTML = diag.capped
    ? `<span class="badge on">${t('Yes')}</span>`
    : `<span class="badge off">${t('No')}</span>`;
  $<HTMLElement>('rStick').textContent = diag.stickMagnitude.toFixed(3);
  $<HTMLElement>('rLayers').textContent = ['default', ...engine.activeLayers].join(' + ');
  $<HTMLElement>('rGyro').textContent = [state.gyro.x, state.gyro.y, state.gyro.z].map((v) => v.toFixed(2)).join(' / ');
  if (mode === 'console') {
    $<HTMLElement>('rPos').textContent = '-';
    $<HTMLElement>('rState').textContent = client.state === 'ready' ? t('Console ({link})', { link: client.link }) : t('Not connected');
  } else if (mode === 'tps') {
    $<HTMLElement>('rPos').textContent = `${(tps.inVehicle ? tps.car.x : tps.x).toFixed(1)}, ${(tps.inVehicle ? tps.car.z : tps.z).toFixed(1)}`;
    $<HTMLElement>('rState').textContent = `${tps.movementName} · ${tps.speedKmh.toFixed(0)} km/h`;
  } else {
    $<HTMLElement>('rPos').textContent = `${fps.x.toFixed(1)}, ${fps.y.toFixed(1)}`;
    $<HTMLElement>('rState').textContent = fps.adsAmount > 0.5 ? t('Aiming') : '-';
  }
  $<HTMLElement>('rLock').textContent = t(lockNote);
}

function renderView(): void {
  // The worker's picture covers the stage exactly while there is one, and at no other time: the practice games and the
  // words below are drawn on the stage's own canvas, under it.
  const fallback = mode === 'console' ? pictureFallback(client.state, performance.now() - player.lastFrameAt) : null;
  if (overlay) {
    const show = mode === 'console' && !fallback;
    if (!show && !overlay.hidden && fallback?.keepPicture) {
      // The last picture stays under "Reconnecting…": here that means copying it to the canvas the words are drawn on.
      view.width = overlay.width;
      view.height = overlay.height;
      viewCtx.drawImage(overlay, 0, 0);
    }
    if (overlay.hidden === show) overlay.hidden = !show;
  }
  // A picture enhancement's element, the same way (the last picture under "Reconnecting..." is whatever the stage has).
  const enhanced = player instanceof VideoPlayer ? player.output?.element : undefined;
  if (enhanced) {
    const show = mode === 'console' && !fallback;
    if (enhanced.hidden === show) enhanced.hidden = !show;
  }
  if (mode === 'fps') renderGame(viewCtx, fps, view.width, view.height);
  else if (mode === 'tps') renderTps(viewCtx, tps, view.width, view.height);
  else {
    if (!fallback) return;
    // The canvas has the picture's own size (1080 pixels high at the top quality) and is scaled down to the screen: the
    // words are sized to the canvas, or on a 1080p picture they were a few pixels high.
    const { size, boxW, boxH } = fallbackTextBox(view.width, view.height);
    viewCtx.fillStyle = '#10141c';
    if (fallback.keepPicture) viewCtx.fillRect(view.width / 2 - boxW / 2, view.height / 2 - boxH * 0.6, boxW, boxH);
    else viewCtx.fillRect(0, 0, view.width, view.height);
    viewCtx.fillStyle = '#9aa5b8';
    viewCtx.font = `${size}px system-ui, sans-serif`;
    viewCtx.textAlign = 'center';
    viewCtx.fillText(fallback.text, view.width / 2, view.height / 2);
  }
  // In console mode the video player draws each frame as it arrives.
}

// ---------------------------------------------------------------- loop

let last = performance.now();
let acc = 0;

// Live reload (dev-reload.ts) must not end a game in progress.
(window as { gtpBusy?: () => boolean }).gtpBusy = () => sessionActive(client.state) || client.state === 'connecting';

// A real controller (DualSense and the like) joins the keyboard and mouse; see gamepad.ts.
const gamepads = new GamepadInput();
let padNow: PadSample | null = null;
{
  const chip = document.getElementById('padChip');
  const status = document.getElementById('padStatus');
  /** The controller that is shown now (null: none), kept so that the words can be put there again in another language. */
  let shown: string | null = null;
  const paint = (): void => {
    if (status) status.textContent = shown === null ? t('No controller connected. Connect a controller (DualSense etc.) by USB or Bluetooth and press any button.') : t('{name} connected: it can be used together with the keyboard and mouse.', { name: shown });
    if (!chip) return;
    chip.hidden = shown === null;
    if (shown !== null) chip.textContent = t('{name} connected', { name: shown });
  };
  gamepads.onChange = (name) => {
    shown = name;
    paint();
    touch.setController(name !== null); // the drawn buttons would only cover the game then
    document.dispatchEvent(new CustomEvent('gtp:controller', { detail: { name } }));
    toast(name === null ? t('The controller was disconnected') : t('{name} connected', { name }), name === null ? 'warn' : 'ok');
  };
  onLang(paint);
}

/** How often the input side has run (the page's own check that it does not wait for the drawing, see runE2e). */
export const inputLoop = { pumps: 0 };

/**
 * The input side: read the pad, step the mapping engine and send what it made. It runs on its own timer, NOT with the
 * drawing: a mouse is felt in the time between the hand moving and the console hearing of it, and tying that to the
 * 60 Hz frame meant it was sent in bursts of four ticks a frame apart (up to 16 ms of delay, uneven from one frame of the
 * game to the next). The timer is as fast as the browser allows (about 4 ms); the ticks it has to catch up on after a
 * stall are still taken one by one.
 */
function pump(): void {
  inputLoop.pumps++;
  const now = performance.now();
  padNow = gamepads.poll();
  if (calibStick && mode === 'console') {
    // The measurement holds the right stick; nothing else is sent, and what the engine would have done is not caught up on after.
    const s = emptyPadState();
    s.rightX = calibStick.x;
    s.rightY = calibStick.y;
    state = s;
    last = now;
    acc = 0;
    client.sendPad(s, false, now);
    return;
  }
  acc += Math.min(0.1, (now - last) / 1000);
  last = now;
  const steps = Math.min(25, Math.floor(acc / TICK + 1e-9));
  if (touch.shown) {
    const look = touch.pad.takeLook();
    if (look.dx !== 0 || look.dy !== 0) feedMouse(look.dx, look.dy);
  }
  if (steps > 0) {
    trialMeter.tick(steps * TICK, meterDx, meterDy, profile.mouse.degPerCount, mode === 'console' && isLocked());
    meterDx = 0;
    meterDy = 0;
    engine.runFor(steps * TICK, TICK, (s) => {
      if (touch.shown) {
        // Fingers on the screen add to whatever a keyboard is doing: buttons and triggers join, the stick takes over.
        const t = touch.pad.output;
        s.buttons |= t.buttons;
        s.l2 = Math.max(s.l2, t.l2);
        s.r2 = Math.max(s.r2, t.r2);
        if (t.stickActive) {
          s.leftX = t.leftX;
          s.leftY = t.leftY;
        }
      }
      mergeGamepad(s, padNow);
      state = s;
      if (mode === 'console') client.sendPad(s, profile.mouse.target === 'gyro', now);
      else active().update(s, TICK);
    });
    acc = steps === 25 ? 0 : acc - steps * TICK;
  } else if (mode === 'console') {
    client.sendPad(state, profile.mouse.target === 'gyro', now);
  }
  // Someone is playing: the picture is held back less (Playout.active). The measurement's own stick does not count.
  if (mode === 'console' && padBusy(state)) player.inputActive();
  // The camera turn prediction learns from the right stick as it went out (it keeps only the changes).
  if (mode === 'console' && player instanceof VideoPlayer) player.turnInput(state.rightX, state.rightY);
}

/** The drawing side: what is on the page, once per frame the browser shows. */
function frame(): void {
  renderView();
  // The key guide lights what is pressed; it touches the page only when that changes.
  if (mode === 'console') padLights.update(state);
  // The pad drawing and the numbers belong to the lab; while that is not on the page they only take time from the picture
  // and from the main thread that the input and the video decoder share.
  if (padCanvas.offsetParent !== null) {
    drawPad();
    updateReadout();
  }
  requestAnimationFrame(frame);
}

setMode(mode, false);
requestAnimationFrame(frame);
setInterval(pump, 4);

// ---------------------------------------------------------------- demo and self test

/**
 * Scripted input for screenshots. It runs on SIMULATED time (tick by tick), not on timers, so the result
 * does not depend on how often the browser schedules frames.
 */
function runDemo(kind: string): void {
  lockNote = N_('Demo input (mouse not locked)');
  const total = kind === 'car' ? 3.6 : kind === 'tps' ? 3.0 : 2.8;
  const T = (s: number): number => Math.round(s / TICK);
  const ticks = T(total);
  for (let i = 0; i < ticks; i++) {
    const t = i * TICK;
    const at = (s: number): boolean => i === T(s);
    if (kind === 'fps') {
      if (at(0.2)) engine.keyDown('KeyW');
      if (at(1.5)) engine.keyUp('KeyW');
      if (i % 2 === 0 && t < 1.8) feedMouse(t < 0.9 ? 8 : 4, t < 0.9 ? 0 : 3);
      if (at(2.2)) engine.mouseButton(0, true);
      if (at(2.6)) engine.mouseButton(0, false);
    } else if (kind === 'tps') {
      if (at(0.2)) engine.keyDown('KeyW');
      if (at(0.3)) engine.keyDown('ShiftLeft');
      if (i % 2 === 0 && t > 0.4 && t < 1.4) feedMouse(6, 0);
      if (at(1.6)) {
        engine.keyUp('ShiftLeft');
        engine.keyUp('KeyW');
      }
      if (at(1.8)) engine.mouseButton(2, true);
      if (at(2.4)) engine.mouseButton(0, true);
      if (at(2.7)) engine.mouseButton(0, false);
    } else {
      // car: sprint to the car, get in with F, drive and steer.
      if (at(0.1)) {
        engine.keyDown('KeyW');
        engine.keyDown('ShiftLeft');
      }
      if (at(0.9)) {
        engine.keyUp('KeyW');
        engine.keyUp('ShiftLeft');
      }
      if (at(1.0)) engine.keyDown('KeyF');
      if (at(1.05)) engine.keyUp('KeyF');
      if (at(1.1)) engine.keyDown('KeyW');
      if (at(1.9)) engine.keyDown('KeyA');
      if (at(2.25)) engine.keyUp('KeyA');
      if (at(3.3)) engine.keyUp('KeyW');
    }
    state = engine.tick(TICK);
    active().update(state, TICK);
  }
}

if (params.has('demo')) {
  const value = params.get('demo');
  runDemo(value === 'car' || value === 'tps' || value === 'fps' ? value : mode);
}

if (params.has('selftest')) {
  const results: string[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    results.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  };

  const drive = (e: MappingEngine, g: { update(p: VirtualPadState, dt: number): void }, dx: number, dy: number, seconds: number): void => {
    const ticks = Math.round(seconds / TICK);
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < ticks + 125; i++) {
      if (i < ticks) {
        const tx = Math.round(((i + 1) * dx) / ticks);
        const ty = Math.round(((i + 1) * dy) / ticks);
        e.mouseMove(tx - sx, ty - sy);
        sx = tx;
        sy = ty;
      }
      g.update(e.tick(TICK), TICK);
    }
  };
  const sample = (): number => {
    const colors = new Set<string>();
    for (let gx = 0; gx < 8; gx++) {
      for (let gy = 0; gy < 6; gy++) {
        const px = viewCtx.getImageData(30 + gx * 75, 30 + gy * 55, 1, 1).data;
        colors.add(`${px[0]},${px[1]},${px[2]}`);
      }
    }
    return colors.size;
  };

  // First-person game.
  const e1 = new MappingEngine(defaultProfile());
  const g1 = new FpsGame(defaultGameSettings());
  drive(e1, g1, 400, 0, 1);
  check('FPS: 400 counts turn the camera 20 degrees', Math.abs(g1.yawTotal - 20) < 0.5, `${g1.yawTotal.toFixed(2)}°`);
  const e2 = new MappingEngine(defaultProfile());
  const g2 = new FpsGame(defaultGameSettings());
  drive(e2, g2, 300, 300, 1);
  check('FPS: diagonal sweep keeps both angles', Math.abs(g2.yawTotal - 15) < 0.6 && Math.abs(g2.pitch + 15) < 0.6, `yaw ${g2.yawTotal.toFixed(2)}°, pitch ${g2.pitch.toFixed(2)}°`);
  const p3 = defaultProfile();
  const s3 = defaultGameSettings();
  s3.responseCurve = 1.6;
  applyMeasuredCalibration(p3, measureCalibration(s3));
  const e3 = new MappingEngine(p3);
  const g3 = new FpsGame(s3);
  drive(e3, g3, 400, 0, 1);
  check('FPS: calibration fixes a curved game', Math.abs(g3.yawTotal - 20) / 20 < 0.04, `${g3.yawTotal.toFixed(2)}°`);
  renderGame(viewCtx, new FpsGame(), view.width, view.height);
  check('FPS: canvas shows a rendered scene', sample() >= 5, `${sample()} distinct colors`);

  // GTA V style third-person game.
  const eT = new MappingEngine(gtaProfile());
  const gT = new TpsGame(defaultTpsSettings());
  drive(eT, gT, 400, 0, 1);
  check('TPS: 400 counts turn the camera 20 degrees', Math.abs(gT.yawTotal - 20) < 0.5, `${gT.yawTotal.toFixed(2)}°`);
  const eS = new MappingEngine(gtaProfile());
  const gS = new TpsGame(defaultTpsSettings());
  eS.keyDown('KeyW');
  eS.keyDown('ShiftLeft');
  for (let i = 0; i < 500; i++) gS.update(eS.tick(TICK), TICK);
  check('TPS: W + held Shift sprints (X auto-tapped)', gS.speed > 7, `${gS.speed.toFixed(2)} m/s`);
  const eR = new MappingEngine(gtaProfile());
  const gR = new TpsGame(defaultTpsSettings());
  eR.keyDown('KeyW');
  for (let i = 0; i < 500; i++) gR.update(eR.tick(TICK), TICK);
  check('TPS: W alone runs but does not sprint', Math.abs(gR.speed - 5.2) < 0.1, `${gR.speed.toFixed(2)} m/s`);
  const eV = new MappingEngine(gtaProfile());
  const gV = new TpsGame(defaultTpsSettings());
  gV.x = 46;
  gV.z = 41;
  eV.keyDown('KeyF');
  for (let i = 0; i < 25; i++) gV.update(eV.tick(TICK), TICK);
  eV.keyUp('KeyF');
  eV.keyDown('KeyW');
  for (let i = 0; i < 500; i++) gV.update(eV.tick(TICK), TICK);
  check('TPS: F gets in, then W is the gas pedal', gV.inVehicle && gV.car.speed > 12, `speed ${gV.car.speed.toFixed(1)} m/s, layers ${eV.activeLayers.join('+')}`);
  renderTps(viewCtx, new TpsGame(), view.width, view.height);
  check('TPS: canvas shows a rendered scene', sample() >= 6, `${sample()} distinct colors`);
  check('pointer lock API', 'requestPointerLock' in view);

  // Codec checks need real time (encoder and decoder run asynchronously), so they belong to the real-time
  // end-to-end run (`npm run e2e`), not to this synchronous self test.
  const pre = $<HTMLElement>('selftest');
  pre.hidden = false;
  pre.textContent = `${results.some((r) => r.startsWith('FAIL')) ? 'SELFTEST FAIL' : 'SELFTEST PASS'}\n${results.join('\n')}`;
}

// ---------------------------------------------------------------- codec checks and end-to-end run

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms: number): Promise<void> {
  const end = performance.now() + ms;
  while (!cond() && performance.now() < end) await sleep(20);
}

/**
 * A player of the kind the page uses (on this thread, or in a worker with ?worker=1) on a canvas of its own, and a way to
 * read a pixel of what it drew.
 */
function testPlayer(w: number, h: number): { p: VideoPlayer | WorkerVideoPlayer; pixel(x: number, y: number): Uint8ClampedArray; settled(): Promise<void>; done(): void } {
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  if (!overlay) {
    const p = new VideoPlayer(cv);
    return { p, pixel: (x, y) => (cv.getContext('2d') as CanvasRenderingContext2D).getImageData(x, y, 1, 1).data, settled: async () => {}, done: () => {} };
  }
  const p = new WorkerVideoPlayer(pictureWorker(), cv.transferControlToOffscreen());
  // A canvas that was handed to a worker has no pixels to read here: what the worker drew is copied to one that has.
  const copy = document.createElement('canvas');
  copy.width = w;
  copy.height = h;
  const copyCtx = copy.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  return {
    p,
    pixel: (x, y) => {
      copyCtx.drawImage(cv, 0, 0, w, h);
      return copyCtx.getImageData(x, y, 1, 1).data;
    },
    // The worker says "drawn" on one way and the browser brings the drawn picture to this thread on another: give that one a moment.
    settled: () => sleep(200),
    done: () => p.destroy(),
  };
}

/** Real image and real H.264 data through the same player the console stream uses. */
async function codecChecks(check: (name: string, ok: boolean, detail?: string) => void): Promise<void> {
  try {
    const made = testPlayer(64, 36);
    const p = made.p;
    const oc = new OffscreenCanvas(64, 36);
    const o = oc.getContext('2d') as OffscreenCanvasRenderingContext2D;
    o.fillStyle = '#20c040';
    o.fillRect(0, 0, 64, 36);
    const png = new Uint8Array(await (await oc.convertToBlob({ type: 'image/png' })).arrayBuffer());
    p.push({ codec: CODEC.PNG, key: true, frameId: 1, inputSeq: 0, ptsMs: 0 }, png);
    await until(() => p.decoded >= 1, 3000);
    await made.settled();
    const px = made.pixel(5, 5);
    made.done();
    check('PNG frame decodes and draws', p.decoded === 1 && px[1]! > 150 && px[0]! < 90, `rgb ${px[0]},${px[1]},${px[2]}`);
  } catch (e) {
    check('PNG frame decodes and draws', false, String(e));
  }

  try {
    const w = 320;
    const h = 180;
    const chunks: { key: boolean; data: Uint8Array; ts: number }[] = [];
    let encError = '';
    const enc = new VideoEncoder({
      output: (c) => {
        const d = new Uint8Array(c.byteLength);
        c.copyTo(d);
        chunks.push({ key: c.type === 'key', data: d, ts: c.timestamp });
      },
      error: (e) => (encError = String(e)),
    });
    enc.configure({ codec: 'avc1.42001f', width: w, height: h, bitrate: 400_000, framerate: 30, avc: { format: 'annexb' }, latencyMode: 'realtime' });
    const oc = new OffscreenCanvas(w, h);
    const o = oc.getContext('2d') as OffscreenCanvasRenderingContext2D;
    for (let i = 0; i < 12; i++) {
      o.fillStyle = i < 6 ? '#d02020' : '#2030d0';
      o.fillRect(0, 0, w, h);
      const f = new VideoFrame(oc, { timestamp: i * 33333 });
      enc.encode(f, { keyFrame: i === 0 || i === 6 });
      f.close();
    }
    await enc.flush();
    const made = testPlayer(w, h);
    const p = made.p;
    // Feed at roughly the pace a stream arrives. Pushing everything at once overruns the decoder queue,
    // which the player (correctly) answers by dropping frames and asking for a keyframe.
    for (const [i, c] of chunks.entries()) {
      p.push({ codec: CODEC.H264, key: c.key, frameId: i + 1, inputSeq: 0, ptsMs: c.ts / 1000 }, c.data);
      await sleep(15);
    }
    // Two frames that come out of the decoder within half a screen refresh cannot both be seen: the older is counted as
    // skipped, not drawn (a worker's decoder hands frames out in pairs now and then). Nothing may be dropped.
    await until(() => p.decoded >= chunks.length, 1500);
    await made.settled();
    const px = made.pixel(10, 10);
    made.done();
    check(
      'H.264 from a real encoder decodes through the player (colour changes red to blue)',
      chunks.length >= 10 && p.decoded >= chunks.length - 2 && p.dropped === 0 && px[2]! > px[0]! + 60,
      `${chunks.length} chunks, ${p.decoded} decoded, ${p.dropped} dropped, last pixel rgb ${px[0]},${px[1]},${px[2]}${encError ? `, encoder error ${encError}` : ''}${p.error ? `, player error ${p.error}` : ''}`,
    );
  } catch (e) {
    check('H.264 from a real encoder decodes through the player', false, String(e));
  }

  // HEVC from the browser's own encoder, where it has one: the codec string the player reads from the stream's parameter
  // sets (src/bridge/hevc.ts) has to be one the browser's decoder takes, and the picture has to come through the player.
  // Skipped (and said so) where the browser cannot encode HEVC; headless Chrome usually cannot.
  {
    const name = 'HEVC from a real encoder: the codec string is read from the stream and the picture decodes through the player';
    try {
      const w = 320;
      const h = 180;
      let encodeAs = '';
      for (const c of ['hev1.1.6.L93.B0', 'hvc1.1.6.L93.B0']) {
        const ok = typeof VideoEncoder !== 'undefined' && (await VideoEncoder.isConfigSupported({ codec: c, width: w, height: h, bitrate: 400_000, framerate: 30, hevc: { format: 'annexb' } } as VideoEncoderConfig).catch(() => ({ supported: false }))).supported;
        if (ok) {
          encodeAs = c;
          break;
        }
      }
      if (!encodeAs) check(`${name} (skipped: this browser cannot encode HEVC)`, true);
      else {
        const chunks: { key: boolean; data: Uint8Array; ts: number }[] = [];
        let encError = '';
        const enc = new VideoEncoder({
          output: (c) => {
            const d = new Uint8Array(c.byteLength);
            c.copyTo(d);
            chunks.push({ key: c.type === 'key', data: d, ts: c.timestamp });
          },
          error: (e) => (encError = String(e)),
        });
        enc.configure({ codec: encodeAs, width: w, height: h, bitrate: 400_000, framerate: 30, hevc: { format: 'annexb' }, latencyMode: 'realtime' } as VideoEncoderConfig);
        const oc = new OffscreenCanvas(w, h);
        const o = oc.getContext('2d') as OffscreenCanvasRenderingContext2D;
        for (let i = 0; i < 12; i++) {
          o.fillStyle = i < 6 ? '#d02020' : '#2030d0';
          o.fillRect(0, 0, w, h);
          const f = new VideoFrame(oc, { timestamp: i * 33333 });
          enc.encode(f, { keyFrame: i === 0 || i === 6 });
          f.close();
        }
        await enc.flush();
        const parsed = chunks[0] ? findHevcCodec(chunks[0].data, hevcHere ?? 'hev1') : null;
        const decodable = parsed !== null && typeof VideoDecoder !== 'undefined' && (await VideoDecoder.isConfigSupported({ codec: parsed }).catch(() => ({ supported: false }))).supported === true;
        let detail = `encoded as ${encodeAs}, read ${parsed ?? 'nothing'} from the stream, decoder takes it: ${decodable}`;
        let ok = parsed !== null && /^(hev1|hvc1)\.\d+\.[0-9A-F]+\.[LH]\d+/.test(parsed);
        if (ok && decodable) {
          const made = testPlayer(w, h);
          const p = made.p;
          if (hevcHere) p.hevcPrefix = hevcHere;
          let failed = '';
          p.onCodecFailed = (_c, reason) => (failed = reason);
          for (const [i, c] of chunks.entries()) {
            p.push({ codec: CODEC.HEVC, key: c.key, frameId: i + 1, inputSeq: 0, ptsMs: c.ts / 1000 }, c.data);
            await sleep(15);
          }
          await until(() => p.decoded >= chunks.length, 1500);
          await made.settled();
          const px = made.pixel(10, 10);
          made.done();
          ok = chunks.length >= 10 && p.decoded >= chunks.length - 2 && !failed && px[2]! > px[0]! + 60;
          detail += `; ${chunks.length} chunks, ${p.decoded} decoded, last pixel rgb ${px[0]},${px[1]},${px[2]}${failed ? `, gave up: ${failed}` : ''}`;
        }
        check(name, ok, `${detail}${encError ? `, encoder error ${encError}` : ''}`);
      }
    } catch (e) {
      check(name, false, String(e));
    }
  }

  if (!overlay) {
    // Camera turn prediction (an experiment, the page's own player only): a scene that pans as a stick says, 100 ms
    // after it says so, encoded by a real H.264 encoder and played at its pace while the stick is told to the player.
    // The prediction has to find the delay and how far the picture moves per second of stick, from the picture alone,
    // and then draw the frame moved ahead of what the stream shows.
    try {
      const w = 320;
      const h = 180;
      const fps = 60;
      const count = 240;
      const lag = 100;
      const gain = -0.8; // picture widths per second at full stick: the content moves left when the stick goes right
      const pattern = [0.9, 0, -0.7, 0.5, 0, -0.9, 0.6, -0.4, 0, 0.8, -0.6, 0];
      const stick = (ms: number): number => pattern[Math.floor(ms / 250) % pattern.length]!;
      const travel = (ms: number): number => {
        let sum = 0;
        for (let t = 0; t < ms; t += 1) sum += stick(t) / 1000;
        return sum * gain * w;
      };
      const strip = new OffscreenCanvas(w * 6, h);
      const so = strip.getContext('2d') as OffscreenCanvasRenderingContext2D;
      let seed = 7;
      for (let x = 0; x < strip.width; ) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const bar = 3 + (seed % 14);
        const v = 40 + (seed >> 8) % 200;
        so.fillStyle = `rgb(${v},${(v * 3) % 256},${255 - v})`;
        so.fillRect(x, 0, bar, h);
        x += bar;
      }
      const chunks: { key: boolean; data: Uint8Array; ts: number }[] = [];
      const enc = new VideoEncoder({
        output: (c) => {
          const d = new Uint8Array(c.byteLength);
          c.copyTo(d);
          chunks.push({ key: c.type === 'key', data: d, ts: c.timestamp });
        },
        error: () => {},
      });
      enc.configure({ codec: 'avc1.42001f', width: w, height: h, bitrate: 1_500_000, framerate: fps, avc: { format: 'annexb' }, latencyMode: 'realtime' });
      const oc = new OffscreenCanvas(w, h);
      const o = oc.getContext('2d') as OffscreenCanvasRenderingContext2D;
      for (let i = 0; i < count; i++) {
        const at = (i * 1000) / fps;
        o.drawImage(strip, -w * 2.5 + travel(Math.max(0, at - lag)), 0);
        const f = new VideoFrame(oc, { timestamp: Math.round(at * 1000) });
        enc.encode(f, { keyFrame: i === 0 });
        f.close();
      }
      await enc.flush();
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const p = new VideoPlayer(cv);
      p.setPlayout({ mode: 'immediate' });
      p.setTurnPrediction(true);
      const start = performance.now();
      for (const [i, c] of chunks.entries()) {
        const at = (i * 1000) / fps;
        while (performance.now() - start < at) await sleep(1);
        p.turnInput(stick(at), 0);
        p.push({ codec: CODEC.H264, key: c.key, frameId: i + 1, inputSeq: 0, ptsMs: c.ts / 1000 }, c.data);
      }
      await sleep(50);
      const st = p.turnStats!;
      // Ahead of the stream: with the stick held right the content is drawn further left than the frame shows it.
      const lastStick = stick((chunks.length * 1000) / fps);
      p.close();
      check(
        'camera turn prediction learns the delay and the turn from a panning picture',
        st.ready && st.lagMs > 70 && st.lagMs < 260 && st.kx < 0 && Math.abs(st.kx - gain) < 0.35,
        `${chunks.length} frames, ready ${st.ready}, delay ${st.lagMs.toFixed(0)} ms (made with ${lag} ms plus decoding), turn ${st.kx.toFixed(2)} widths/s (made with ${gain}), fit ${st.fit.toFixed(2)}, stick at the end ${lastStick}`,
      );
      p.setTurnPrediction(false);
    } catch (e) {
      check('camera turn prediction learns the delay and the turn from a panning picture', false, String(e));
    }

    // DLSS 5 comes from a Windows program: it can be chosen on Windows only, and choosing nothing starts nothing.
    const dlss5Option = [...$<HTMLSelectElement>('enhanceMode').options].find((o) => o.value === 'dlss5');
    check('DLSS 5 is in the list, to be chosen on a Windows PC only', !!dlss5Option && dlss5Option.disabled === !onWindows && $<HTMLElement>('dlss5Box').hidden);
    check('the browser names the graphics card, not itself', rendererOfThisDevice() !== '' && !/^WebKit WebGL$/.test(rendererOfThisDevice()), rendererOfThisDevice());
    // A link no program knows must leave the page, and with it the game, alone (not on Windows, where it could start the program).
    if (!onWindows) check('a start link this device does not know leaves the page running', (await startNeuralScreen(400)) === false && document.visibilityState === 'visible');

    // Picture enhancement (a test switch): each WebGL upscaler takes a small picture with a black and white edge and a red
    // corner to four times its size. The corner has to stay at the top left (the rows the right way up), the colours on
    // both sides of the edge have to survive (no black holes from a division by zero), and the edge has to be no softer
    // than plain scaling makes it.
    try {
      const src = new OffscreenCanvas(64, 36);
      const so = src.getContext('2d') as OffscreenCanvasRenderingContext2D;
      so.fillStyle = '#000';
      so.fillRect(0, 0, 32, 36);
      so.fillStyle = '#fff';
      so.fillRect(32, 0, 32, 36);
      so.fillStyle = '#f00';
      so.fillRect(0, 0, 8, 8);
      const read = document.createElement('canvas');
      read.width = 256;
      read.height = 144;
      const rc = read.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      const soft: Record<string, number> = {};
      const notes: string[] = [];
      let ok = true;
      for (const mode of ['bilinear', 'sharpen', 'fsr'] as const) {
        const up = new GlUpscaler(document.createElement('canvas'), mode, () => ({ width: 256, height: 144 }));
        up.draw(await createImageBitmap(src));
        rc.drawImage(up.element, 0, 0); // in the same task as the drawing: the canvas still has its picture
        up.close();
        const row = rc.getImageData(0, 100, 256, 1).data;
        const corner = rc.getImageData(10, 10, 1, 1).data;
        const grey = (x: number): number => row[x * 4 + 1]!;
        soft[mode] = 0;
        for (let x = 0; x < 256; x++) if (grey(x) > 25 && grey(x) < 230) soft[mode]!++;
        const good = corner[0]! > 200 && corner[1]! < 60 && grey(40) < 15 && grey(220) > 240 && grey(100) < 15 && grey(160) > 240;
        ok &&= good;
        notes.push(`${mode}: corner rgb ${corner[0]},${corner[1]},${corner[2]}, dark ${grey(40)}, light ${grey(220)}, edge ${soft[mode]} px wide`);
      }
      ok &&= soft.fsr! <= soft.bilinear! && soft.sharpen! <= soft.bilinear!;
      check('the WebGL upscalers keep the picture the right way up, keep its colours and sharpen its edges', ok, notes.join('; '));
    } catch (e) {
      check('the WebGL upscalers keep the picture the right way up, keep its colours and sharpen its edges', false, String(e));
    }
    // The <video> way: frames made in the page have to reach a <video> element, in the browsers that can do it.
    if (videoOutputSupported()) {
      try {
        const video = document.createElement('video');
        video.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:36px;opacity:0;pointer-events:none';
        document.body.append(video);
        const out = new VideoElementOutput(video);
        const src = new OffscreenCanvas(96, 54);
        const so = src.getContext('2d') as OffscreenCanvasRenderingContext2D;
        for (let i = 0; i < 40 && video.videoWidth === 0; i++) {
          so.fillStyle = `rgb(${i * 6},80,160)`;
          so.fillRect(0, 0, 96, 54);
          out.draw(await createImageBitmap(src));
          await sleep(20);
        }
        const size = `${video.videoWidth}x${video.videoHeight}`;
        out.close();
        video.remove();
        check('frames made in the page reach a video element (for the browser\'s own upscaler)', size === '96x54', `video ${size}`);
      } catch (e) {
        check('frames made in the page reach a video element (for the browser\'s own upscaler)', false, String(e));
      }
    }
  }

  try {
    // Sound: a real Opus encoder makes a 440 Hz tone in 10 ms frames, as the console's frames are; they go through the
    // sound player (decode, schedule) and what reaches the sound card is measured: is it the tone, not silence or noise?
    const rate = 48000;
    const frameSize = 480;
    const frames: Uint8Array[] = [];
    let encError = '';
    const enc = new AudioEncoder({
      output: (c) => {
        const d = new Uint8Array(c.byteLength);
        c.copyTo(d);
        frames.push(d);
      },
      error: (e) => (encError = String(e)),
    });
    enc.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: 2, bitrate: 96_000, opus: { frameDuration: 10_000, application: 'lowdelay' } } as AudioEncoderConfig);
    const total = 60;
    for (let i = 0; i < total; i++) {
      const pcm = new Float32Array(frameSize * 2); // planar: left, then right
      for (let n = 0; n < frameSize; n++) {
        const v = 0.5 * Math.sin((2 * Math.PI * 440 * (i * frameSize + n)) / rate);
        pcm[n] = v;
        pcm[frameSize + n] = v;
      }
      const data = new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfFrames: frameSize, numberOfChannels: 2, timestamp: i * 10_000, data: pcm });
      enc.encode(data);
      data.close();
    }
    await enc.flush();
    // A real audio context, wrapped to see each piece as it is handed to the sound card.
    const real = new AudioContext();
    const heard: Float32Array[] = [];
    const wrapped = {
      get currentTime() {
        return real.currentTime;
      },
      get state() {
        return real.state;
      },
      destination: real.destination,
      createBuffer: (c: number, l: number, r: number) => real.createBuffer(c, l, r),
      createGain: () => real.createGain(),
      createBufferSource: () => {
        const node = real.createBufferSource();
        const start = node.start.bind(node);
        node.start = (when?: number) => {
          if (node.buffer && node.buffer.length > 1) heard.push(Float32Array.from(node.buffer.getChannelData(0)));
          start(when);
        };
        return node;
      },
      resume: () => real.resume(),
      suspend: () => real.suspend(),
      close: () => real.close(),
    };
    const sound = new AudioPlayer({ createContext: () => wrapped as never });
    sound.unlock();
    await sound.start({ channels: 2, bits: 16, rate, frameSize });
    // At the pace a console sends them (10 ms a frame; a hair slower, so that nothing piles up and nothing is dropped,
    // which would break the wave and make the pitch measurement meaningless).
    for (const f of frames) {
      sound.push(false, f);
      await sleep(11);
    }
    await until(() => sound.stats.decoded >= frames.length || sound.stats.errors > 0, 3000);
    // The tone's strength (RMS of 0.5 sine is 0.354) and pitch (zero crossings in the pieces handed over).
    const flat = heard.flatMap((p) => [...p]);
    const rms = flat.length ? Math.sqrt(flat.reduce((s, x) => s + x * x, 0) / flat.length) : 0;
    let crossings = 0;
    for (let n = 1; n < flat.length; n++) if (flat[n - 1]! < 0 && flat[n]! >= 0) crossings++; // across the pieces' borders too
    const seconds = flat.length / rate;
    const hz = seconds > 0 ? crossings / seconds : 0;
    check(
      'Opus from a real encoder decodes through the sound player (a 440 Hz tone comes out, at the right strength)',
      frames.length >= total - 2 && sound.stats.decoded >= frames.length - 1 && sound.stats.errors === 0 && rms > 0.25 && rms < 0.45 && Math.abs(hz - 440) < 30,
      `${frames.length} frames, ${sound.stats.decoded} decoded, ${sound.stats.errors} errors, rms ${rms.toFixed(3)}, about ${hz.toFixed(0)} Hz${encError ? `, encoder error ${encError}` : ''}${sound.stats.reason ? `, ${sound.stats.reason}` : ''}`,
    );
    sound.destroy();
  } catch (e) {
    check('Opus from a real encoder decodes through the sound player', false, String(e));
  }
}

/** Real browser, real WebSocket, real bridge (driven by tools/e2e-browser.mjs). Reports back over the socket. */
async function runE2e(): Promise<void> {
  const lines: string[] = [];
  let pass = true;
  let frame = '';
  const check = (name: string, ok: boolean, detail = ''): void => {
    if (!ok) pass = false;
    lines.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  };
  // ?worker=1: the worker's canvas is not in the page before there is a picture (the words before a stream are under it).
  const overlayWasHidden = overlay?.hidden;
  try {
    setMode('console', false);
    client.connect(bridgeUrl.value, bridgeToken, consoleMac, chosenQuality(), false);
    await until(() => client.state === 'ready', 5000);
    check('connected and authenticated', client.state === 'ready', client.detail);

    engine.keyDown('KeyW'); // left stick up on the default profile
    engine.mouseButton(0, true); // R2
    for (let i = 0; i < 60; i++) {
      feedMouse(6, 2);
      await sleep(16);
    }
    await until(() => player.decoded >= 20, 4000);
    check('PNG video frames reach the canvas', player.decoded >= 20, `${player.decoded} decoded, ${player.dropped} dropped`);
    if (overlay) {
      // ?worker=1: the frames counted above were drawn by the worker, on the canvas over the stage. Is that canvas where the stage
      // is, to the pixel, and is there a picture on it (the test double's: several colours), read back the way a screenshot reads it?
      const a = overlay.getBoundingClientRect();
      const b = view.getBoundingClientRect();
      const probe = document.createElement('canvas');
      probe.width = 64;
      probe.height = 36;
      const probeCtx = probe.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      probeCtx.drawImage(overlay, 0, 0, 64, 36);
      const colours = new Set<string>();
      for (let x = 2; x < 64; x += 6) for (let y = 2; y < 36; y += 6) colours.add(probeCtx.getImageData(x, y, 1, 1).data.slice(0, 3).join(','));
      const same = Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
      check('the picture is drawn by a worker, on a canvas laid exactly over the stage that was not in the page before', player instanceof WorkerVideoPlayer && overlayWasHidden === true && !overlay.hidden && same && colours.size >= 4 && player.lastFrameAt > 0 && performance.now() - player.lastFrameAt < 1000, `${Math.round(a.width)}x${Math.round(a.height)} at ${Math.round(a.left)},${Math.round(a.top)} over ${Math.round(b.width)}x${Math.round(b.height)} at ${Math.round(b.left)},${Math.round(b.top)}, ${colours.size} colours, last frame ${(performance.now() - player.lastFrameAt).toFixed(0)} ms ago`);
    }
    // The data channel (UDP) opens by itself next to the WebSocket, and the picture moves to it.
    await until(() => client.transport === 'udp' && client.serverStats.transport === 'udp', 6000);
    const decodedBefore = player.decoded;
    await until(() => player.decoded >= decodedBefore + 10, 3000);
    check('the picture comes over the data channel (UDP), next to the WebSocket', client.transport === 'udp' && client.serverStats.transport === 'udp' && player.decoded >= decodedBefore + 10, `${client.transport}/${String(client.serverStats.transport)}, ${player.decoded - decodedBefore} more decoded, ${$<HTMLElement>('cPath').textContent}`);
    await until(() => client.inputLatencyMs > 0, 3000);
    check('input to picture latency measured', client.inputLatencyMs > 0 && client.inputLatencyMs < 500, `${client.inputLatencyMs.toFixed(0)} ms median`);
    // The bridge reports the pad it had last, once a second: the mouse has to be moving when it looks (it used to have
    // stopped seconds before, and the check passed only when everything above happened to be quick).
    const moving = setInterval(() => feedMouse(6, 2), 16);
    await until(() => Number(client.serverStats.padsPerSecond) > 0 && (client.serverStats.lastPad as { rx?: number } | undefined)?.rx !== 0, 4000);
    clearInterval(moving);
    const last = client.serverStats.lastPad as { ly: number; r2: number; rx: number } | undefined;
    check('bridge saw W as stick up, left click as R2, mouse as right stick', !!last && last.ly < -30000 && last.r2 === 255 && last.rx !== 0, JSON.stringify(last));
    check('round trip time measured', client.rttMs > 0, `${client.rttMs.toFixed(1)} ms`);
    // Keep one frame the test double drew from the pad it received, so it can be looked at.
    frame = picture.toDataURL('image/png');

    client.sendJson({ type: 'quality', preset: 'saver', fps: 15 });
    await sleep(2600);
    check('quality change takes effect (frame rate follows)', client.fpsIn >= 8 && client.fpsIn <= 20, `${client.fpsIn} fps received`);

    // A line that does not keep up: after the first seconds of a stream, ten bad seconds bring the offer of a lighter picture,
    // and taking it moves the quality one step down. (The seconds are made up here: one event is one second to the page.)
    const quality = $<HTMLSelectElement>('qualityPreset');
    quality.value = 'balanced'; // the start depends on the device (web/quality-choice.ts); this check steps down from Balanced
    const offer = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('.toast.offer button');
    for (let i = 0; i < 80 && !offer(); i++) {
      document.dispatchEvent(new CustomEvent('gtp:stats', { detail: { fps: 9, kbps: 300, rttMs: 20, latencyMs: 0, delayMs: 0, hitches: 3, hitchesTotal: 0 } }));
      await sleep(250);
    }
    check('a picture that does not keep up brings the offer of a lighter one', quality.value === 'balanced' && offer() !== null, offer()?.textContent ?? 'no offer');
    offer()?.click();
    await sleep(300);
    check('and taking it moves the quality one step down', quality.value === 'saver', quality.value);

    // The registration opens on its first step and looks for the console by itself: a card per console, the likely one chosen.
    document.dispatchEvent(new CustomEvent('gtp:open-add'));
    await until(() => document.querySelector('#regHost .reg-card') !== null, 4000);
    const card = document.querySelector<HTMLElement>('#regHost .reg-card');
    check('opening the registration finds the console by itself and offers it as a card', card?.dataset.address === '192.168.1.50' && card.getAttribute('aria-checked') === 'true', card?.outerHTML ?? 'no card');
    check('and the address of the chosen card is the one to register', $<HTMLInputElement>('regAddr').value === '192.168.1.50');
    const inDialog = (id: string): number => [...document.querySelectorAll('#addDialog input')].findIndex((e) => e.id === id);
    check('the steps come in the order a person can do them: console, account, then the code', inDialog('regAddr') < inDialog('regAccount') && inDialog('regAccount') < inDialog('regPin'));

    // Getting the PSN account id: the button stays off until the notice is accepted, then the pasted address is sent.
    const psnGo = $<HTMLButtonElement>('psnGo');
    check('the account id button is off until the notice is accepted', psnGo.disabled);
    $<HTMLInputElement>('psnAck').click();
    check('accepting the notice turns the button on', !psnGo.disabled);
    $<HTMLInputElement>('psnUrl').value = 'https://remoteplay.dl.playstation.net/remoteplay/redirect?code=E2ELoginCode-123&cid=x';
    psnGo.click();
    await until(() => (regMsg.textContent ?? '').includes('saved'), 12000); // generous: this is about the result, and a busy machine is slow
    check('the account id is fetched and saved through the page', (regMsg.textContent ?? '').includes('saved'), regMsg.textContent ?? '');
    check('the one-time login code is cleared from the page afterwards', $<HTMLInputElement>('psnUrl').value === '');
    await until(() => !$<HTMLDetailsElement>('regAccountStep').open, 3000);
    check('once an account id is saved, its step is folded away', !$<HTMLDetailsElement>('regAccountStep').open);

    // The registration form: fill it in like a person would and press the button (no account id typed: the saved one is used).
    $<HTMLInputElement>('regAddr').value = '192.168.1.50';
    $<HTMLInputElement>('regPin').value = '2468 0135';
    $<HTMLButtonElement>('regGo').click();
    await until(() => ($<HTMLElement>('regList').textContent ?? '').includes('E2E console'), 4000);
    check('registration form registers a console and lists it', ($<HTMLElement>('regList').textContent ?? '').includes('E2E console'), regMsg.textContent ?? '');
    check('the PIN is cleared from the page after the attempt', $<HTMLInputElement>('regPin').value === '');
    check('the registration key never reaches the page', !document.body.innerText.includes('00112233445566778899aabbccddeeff'));
    $<HTMLDialogElement>('addDialog').close(); // a modal window left open would take the touches of the next checks

    // The key layout editor: a row per pad control, a key added by pressing it, the press style changed with the select.
    const padRow = (label: string): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>('#keymap .keymap-row')].find((r) => r.querySelector('.keymap-pad')?.textContent === label);
    check('the key layout editor lists every pad control', document.querySelectorAll('#keymap .keymap-row').length >= 26, `${document.querySelectorAll('#keymap .keymap-row').length} rows`);
    check('the key layout panel names the keys', /Space/.test($<HTMLElement>('keysList').textContent ?? '') && /Left click/.test($<HTMLElement>('keysList').textContent ?? ''));
    padRow('□')?.querySelector<HTMLButtonElement>('.keymap-add')?.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG', bubbles: true, cancelable: true }));
    await sleep(60);
    check('pressing a key after "+ Key" binds it to that button', profile.layers[0]!.bindings.KeyG === 'btn:box', String(profile.layers[0]!.bindings.KeyG));
    const how = [...(padRow('□')?.querySelectorAll<HTMLElement>('.keymap-binding') ?? [])].find((b) => b.querySelector('.keycap')?.textContent === 'G')?.querySelector<HTMLSelectElement>('select[aria-label="How the button is pressed"]');
    if (how) {
      how.value = 'tap';
      how.dispatchEvent(new Event('change'));
    }
    await sleep(60);
    check('the press style of a binding can be changed to a tap', profile.layers[0]!.bindings.KeyG === 'tap:box', String(profile.layers[0]!.bindings.KeyG));
    padRow('□')?.querySelector<HTMLButtonElement>('.keymap-add')?.click();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', bubbles: true, cancelable: true }));
    await sleep(60);
    check('a key the browser keeps for itself is refused with the reason', profile.layers[0]!.bindings.ControlLeft === undefined && /Ctrl/.test($<HTMLElement>('profileMsg').textContent ?? ''), $<HTMLElement>('profileMsg').textContent ?? '');
    // Saving under a name and getting it back.
    profileName.value = 'E2E game';
    $<HTMLButtonElement>('profileSave').click();
    useProfile(defaultProfile());
    check('a fresh layout no longer has the change', profile.layers[0]!.bindings.KeyG === undefined);
    profilePick.value = 'saved:E2E game';
    profilePick.dispatchEvent(new Event('change'));
    check('a saved profile comes back with its changes', profile.layers[0]!.bindings.KeyG === 'tap:box' && profile.game.name === 'E2E game', profile.game.name);
    useProfile(defaultProfile());
    // A profile per game (game-profile.ts): saved while a game runs, it is that game's, and comes back by itself when it runs again.
    noteRunningTitle(consoleMac, { id: 'PPSA00002_00', name: 'Second E2E Game' });
    await sleep(30);
    check('a game with no saved profile changes nothing', profile.game.name === 'Default', profile.game.name);
    profileName.value = 'E2E for a game';
    $<HTMLButtonElement>('profileSave').click();
    check('a profile saved while a game runs is that game\'s', savedProfiles()['E2E for a game']?.game.id === 'PPSA00002_00' && /Second E2E Game/.test($<HTMLElement>('profileMsg').textContent ?? ''), $<HTMLElement>('profileMsg').textContent ?? '');
    useProfile(defaultProfile());
    noteRunningTitle(consoleMac, { id: 'PPSA00003_00', name: 'Third' });
    noteRunningTitle(consoleMac, { id: 'PPSA00002_00', name: 'Second E2E Game' });
    await until(() => profile.game.name === 'E2E for a game', 1000);
    check('when the game runs again its profile is used, and a toast says so', profile.game.name === 'E2E for a game' && [...document.querySelectorAll('#toasts .toast')].some((e) => /Second E2E Game/.test(e.textContent ?? '')), profile.game.name);
    noteRunningTitle(consoleMac, null);
    useProfile(defaultProfile());
    // The share link (profile-link.ts) with this browser's CompressionStream.
    const link = await profileLink(profile, location);
    const back = await decodeProfileLink(profileFromHash(new URL(link).hash) ?? '');
    check('a profile goes into a link, deflated, and comes back the same', link.startsWith(`${location.origin}${location.pathname}#profile=d.`) && back.ok && JSON.stringify(back.profile) === JSON.stringify(profile), `${link.length} characters`);
    // The cover's lists are the options themselves, said twice (home-facts.ts): a choice in one shows in the other.
    const coverQuality = $<HTMLSelectElement>('heroQuality');
    const keptQuality = $<HTMLSelectElement>('qualityPreset').value;
    const otherQuality = keptQuality === 'balanced' ? 'saver' : 'balanced';
    $<HTMLSelectElement>('qualityPreset').value = otherQuality;
    $<HTMLSelectElement>('qualityPreset').dispatchEvent(new Event('change'));
    const coverFollows = coverQuality.value === otherQuality && $<HTMLElement>('factQuality').textContent!.includes('30');
    coverQuality.value = keptQuality;
    coverQuality.dispatchEvent(new Event('change'));
    check('the quality on the cover and in the options is one choice', coverFollows && $<HTMLSelectElement>('qualityPreset').value === keptQuality, `${otherQuality} ${keptQuality}`);
    // Hold or toggle (press-mode.ts): a switch each for aiming and sprinting in the key settings.
    const modeBoxes = $<HTMLElement>('keymap').querySelectorAll<HTMLInputElement>('.keymap-modes input');
    modeBoxes[0]?.click();
    await sleep(30);
    const aimToggled = profile.layers.find((l) => l.name === 'aim')?.bindings.Mouse2;
    $<HTMLElement>('keymap').querySelector<HTMLInputElement>('.keymap-modes input')?.click();
    await sleep(30);
    check('the key settings switch aiming between hold and toggle', modeBoxes.length === 2 && aimToggled === 'latch:l2' && profile.layers.find((l) => l.name === 'aim')?.bindings.Mouse2 === 'trigger:l2', `${modeBoxes.length} switches, ${aimToggled}`);
    // The offer to measure a game that has no table (player-ui.ts), and putting it away.
    const note = $<HTMLElement>('measureNote');
    const offered = !note.hidden;
    $<HTMLButtonElement>('measureNoteClose').click();
    check('a profile with no measured table offers the measuring, and "Not now" puts it away', offered && note.hidden, `${offered} ${note.hidden}`);
    localStorage.removeItem('gtp.measure.dismissed');
    // The sensitivity from another game (mouse-feel.ts).
    const sensBefore = profile.mouse.degPerCount;
    $<HTMLSelectElement>('sensFrom').value = 'source';
    $<HTMLSelectElement>('sensFrom').dispatchEvent(new Event('change'));
    $<HTMLInputElement>('sensValue').value = '2';
    $<HTMLInputElement>('sensDpi').value = '800';
    $<HTMLButtonElement>('sensApply').click();
    check('CS2 sensitivity 2 becomes 0.044 degrees per count, and the note says what it means', profile.mouse.degPerCount === 0.044 && /0\.0440/.test($<HTMLElement>('sensNote').textContent ?? ''), `${profile.mouse.degPerCount}: ${$<HTMLElement>('sensNote').textContent}`);
    mouseFeel.set({ degPerCount: sensBefore });
    // The key guide lights what is pressed.
    const lit = (pad: string): boolean => !!$<HTMLElement>('keyGuideList').querySelector(`[data-pad="${pad}"]`)?.classList.contains('pm-lit');
    engine.keyDown('Space');
    await until(() => lit('cross'), 2000);
    const crossLit = lit('cross');
    engine.keyUp('Space');
    await until(() => !lit('cross'), 2000);
    check('the key guide lights a button while it is pressed, and not after', crossLit && !lit('cross'), `${crossLit}`);
    // Switching profiles lets go of everything, as it should. The checks that follow expect W and the left button held.
    engine.keyDown('KeyW');
    engine.mouseButton(0, true);
    await sleep(200);

    // Playing by touch: the controls come up over the picture, and fingers reach the console side as pad input.
    engine.releaseAll();
    touchToggle.checked = true;
    touchToggle.dispatchEvent(new Event('change'));
    const layer = $<HTMLElement>('touchLayer');
    check('the touch controls come up while connected', !layer.hidden && document.body.classList.contains('touch-live') && layer.querySelectorAll('[data-c]').length === 18);
    const finger = (type: string, id: number, x: number, y: number): void => void layer.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    const centre = (c: string): [number, number] => {
      const r = layer.querySelector<HTMLElement>(`[data-c="${c}"]`)!.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    };
    const seenPad = (): { buttons: number; ly: number; rx: number; r2: number } => (client.serverStats.lastPad ?? { buttons: 0, ly: 0, rx: 0, r2: 0 }) as { buttons: number; ly: number; rx: number; r2: number };
    finger('pointerdown', 21, ...centre('cross'));
    finger('pointerdown', 22, ...centre('r2'));
    finger('pointerdown', 23, innerWidth * 0.15, innerHeight * 0.75); // empty space on the left: the stick
    finger('pointermove', 23, innerWidth * 0.15, innerHeight * 0.75 - 70);
    await until(() => (seenPad().buttons & BUTTON.cross) !== 0 && seenPad().r2 === 255 && seenPad().ly < -30000, 2500);
    check('a finger on ✕ and on R2 and a thumb pushed up reach the console side', (seenPad().buttons & BUTTON.cross) !== 0 && seenPad().r2 === 255 && seenPad().ly < -30000, JSON.stringify(seenPad()));
    check('the pressed button is drawn as pressed and the stick is shown under the thumb', layer.querySelector('[data-c="cross"]')!.classList.contains('on') && !layer.querySelector<HTMLElement>('.tc-stick-base')!.hidden);
    let turned = 0;
    finger('pointerdown', 24, innerWidth * 0.6, innerHeight * 0.45); // empty space on the right: the camera
    for (let i = 1; i <= 20; i++) {
      finger('pointermove', 24, innerWidth * 0.6 + i * 6, innerHeight * 0.45);
      await sleep(16);
      turned = Math.max(turned, Math.abs(state.rightX));
    }
    check('dragging on the right turns the camera', turned > 0.05, `right stick up to ${turned.toFixed(2)}`);
    for (const id of [21, 22, 23, 24]) finger('pointerup', id, 0, 0);
    await until(() => seenPad().buttons === 0 && seenPad().r2 === 0 && Math.abs(seenPad().ly) < 2000, 2500);
    check('lifting the fingers lets go of everything', seenPad().buttons === 0 && seenPad().r2 === 0 && Math.abs(seenPad().ly) < 2000, JSON.stringify(seenPad()));
    touchToggle.checked = false;
    touchToggle.dispatchEvent(new Event('change'));
    check('turning the touch controls off puts the page back', layer.hidden && !document.body.classList.contains('touch-live'));

    // The controls over the picture and the rest of the interface (player-ui.ts, app.ts).
    const click = (id: string): void => $<HTMLButtonElement>(id).click();
    const toasts = (): string => document.getElementById('toasts')?.textContent ?? '';
    check('the bar over the picture is up while connected', !$<HTMLElement>('hud').hidden && $<HTMLElement>('ps5Stage').dataset.live === 'true');
    click('hudStats');
    await sleep(50);
    check('the stats button opens the connection panel', !$<HTMLElement>('statsPanel').hidden && $<HTMLElement>('hudStats').getAttribute('aria-pressed') === 'true');
    click('hudStats');
    // The stream's numbers over the picture (F2, or the item under More), refreshed twice a second.
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F2', bubbles: true, cancelable: true }));
    await sleep(600);
    const numbers = $<HTMLElement>('statsOverlay');
    check('F2 puts the stream numbers over the picture', !numbers.hidden && /\d+×\d+ · \d+ fps shown/.test(numbers.textContent ?? '') && /Decode .* pacing \+\d+ ms/.test(numbers.textContent ?? ''), numbers.textContent ?? '');
    click('hudOverlay');
    check('and the item under More takes them away', numbers.hidden && $<HTMLElement>('hudOverlay').getAttribute('aria-pressed') === 'false');
    // The mouse feel: in a card beside the picture (to be changed with the game in view), and in a panel of its own on the left
    // over the picture (for full screen); the starting points and sliders change the profile the settings page shows.
    check('the mouse feel is in its card beside the picture while its panel is closed', $<HTMLElement>('feelSlot').contains($<HTMLElement>('qSens')));
    const tab = (pane: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`[role="tab"][aria-controls="${pane}"]`)!;
    tab('feelTabFine').click();
    check('the "Fine-tune" tab shows the sliders and the screen delay', !$<HTMLElement>('feelTabFine').hidden && $<HTMLElement>('feelTabKeys').hidden && tab('feelTabFine').getAttribute('aria-selected') === 'true' && $<HTMLElement>('feelTabFine').contains($<HTMLElement>('feelDelay')));
    tab('feelTabKeys').click();
    check('the starting points stay in view on the other tab too, outside both', $<HTMLElement>('feelTabFine').hidden && !$<HTMLElement>('feelTabKeys').hidden && !$<HTMLElement>('feelPresets').closest('[role="tabpanel"]') && $<HTMLElement>('feelPresets').getBoundingClientRect().height > 0);
    tab('feelTabFine').click();
    tab('sideTabRoute').click();
    check('the PS5 card shows one part at a time: the route', !$<HTMLElement>('sideTabRoute').hidden && $<HTMLElement>('sideTabConsole').hidden && $<HTMLElement>('sideTabOpts').hidden);
    tab('sideTabConsole').click();
    check('and back to the console', !$<HTMLElement>('sideTabConsole').hidden && $<HTMLElement>('sideTabRoute').hidden);
    click('hudFeel');
    await sleep(50);
    check('the mouse feel button opens its panel, in the place of the others on the left', !$<HTMLElement>('feelPanel').hidden && $<HTMLElement>('statsPanel').hidden && $<HTMLElement>('hudFeel').getAttribute('aria-pressed') === 'true');
    check('and the controls are in the panel now', $<HTMLElement>('feelPanelSlot').contains($<HTMLElement>('qSens')) && !$<HTMLElement>('feelSlot').contains($<HTMLElement>('qSens')));
    const feelWas = mouseFeel.read();
    const sharp = document.querySelector<HTMLButtonElement>('#feelPresets [data-preset="sharp"]');
    sharp?.click();
    check('"Crisp" takes away the smoothing', profile.mouse.smoothingMs === 0 && profile.mouse.smoothingFadeRate === 0 && profile.mouse.carryMs === 100 && sharp?.getAttribute('aria-pressed') === 'true', `${profile.mouse.smoothingMs} ${profile.mouse.carryMs}`);
    check('and the settings page shows the same numbers', $<HTMLInputElement>('smoothingMs').value === '0' && $<HTMLInputElement>('carryMs').value === '100');
    const qs = $<HTMLInputElement>('qSens');
    qs.value = '0.07';
    qs.dispatchEvent(new Event('input'));
    check('the sensitivity slider changes the profile (and its number)', profile.mouse.degPerCount === 0.07 && $<HTMLOutputElement>('q_sens').textContent === '0.070' && $<HTMLOutputElement>('o_degPerCount').textContent === '0.070', String(profile.mouse.degPerCount));
    document.querySelector<HTMLButtonElement>('#feelPresets [data-preset="balanced"]')?.click();
    check('"Balanced" fades the smoothing out with speed, and the settings page shows it', profile.mouse.smoothingMs === 12 && profile.mouse.smoothingFadeRate === 40 && $<HTMLInputElement>('smoothingFadeRate').value === '40' && $<HTMLInputElement>('qFade').value === '40');
    document.querySelector<HTMLButtonElement>('#feelPresets [data-preset="smooth"]')?.click();
    mouseFeel.set(feelWas);
    check('the feel can be put back as it was', JSON.stringify(mouseFeel.read()) === JSON.stringify(feelWas), JSON.stringify(mouseFeel.read()));
    const delayBtn = (v: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`#feelDelay [data-playout="${v}"]`)!;
    delayBtn('immediate').click();
    check('"Lowest delay" in the panel is the same choice as in the options', $<HTMLSelectElement>('playoutMode').value === 'immediate' && player.playout.mode === 'immediate' && delayBtn('immediate').getAttribute('aria-pressed') === 'true' && delayBtn('smooth').getAttribute('aria-pressed') === 'false');
    delayBtn('smooth').click();
    check('and back to smooth', $<HTMLSelectElement>('playoutMode').value === 'smooth' && player.playout.mode === 'smooth');
    await sleep(1200);
    check('the panel shows the delay in numbers', /Display \+\d+ ms/.test($<HTMLElement>('q_delay').textContent ?? ''), $<HTMLElement>('q_delay').textContent ?? '');
    // The measuring is started from the settings; its buttons and its words are repeated in the panel.
    const calStatus = $<HTMLElement>('consoleCalibrateStatus');
    const calWas = calStatus.textContent;
    calStatus.textContent = 'test words';
    await sleep(30);
    check('the words of the game measuring are repeated in the panel', $<HTMLElement>('feelCalStatus').textContent === 'test words', $<HTMLElement>('feelCalStatus').textContent ?? '');
    calStatus.textContent = calWas;
    const calApply = $<HTMLButtonElement>('consoleCalibrateApply');
    const applyWas = calApply.hidden;
    calApply.hidden = false;
    await sleep(30);
    check('and so is the button that applies the result', !$<HTMLButtonElement>('feelCalApply').hidden);
    calApply.hidden = applyWas;
    click('hudFeel');
    check('the panel closes with its button', $<HTMLElement>('feelPanel').hidden);
    check('and the controls go back to their card', $<HTMLElement>('feelSlot').contains($<HTMLElement>('qSens')));

    // The study of the feel: candidates one after another, a score for each, kept here and on the server. Nothing in this page can lock
    // the mouse, so the time with it in the game's hands is given to the meter by hand.
    const knobsNow = (): string => describeKnobs({ smoothingMs: profile.mouse.smoothingMs, smoothingFadeRate: profile.mouse.smoothingFadeRate, carryMs: profile.mouse.carryMs, curve: profile.mouse.curve });
    const feelBefore = knobsNow();
    const sensStudy = profile.mouse.degPerCount;
    const playFor = (seconds: number): void => trialMeter.tick(seconds, 0, 0, profile.mouse.degPerCount, true);
    type Kept = Array<{ id: string; preset: string; score: number; flags: Record<string, number>; scene: string | null; feel: { degPerCount: number } }>;
    const keptNow = (): Kept => JSON.parse(localStorage.getItem('gtp.study.ratings') ?? '[]') as Kept;
    const sentNow = (): string[] => JSON.parse(localStorage.getItem('gtp.study.sent') ?? '[]') as string[];
    const stripEl = document.querySelector<HTMLElement>('.study-strip')!;
    const release = (...codes: string[]): void => codes.forEach((code) => window.dispatchEvent(new KeyboardEvent('keyup', { code })));
    localStorage.removeItem('gtp.study.ratings');
    const study = (await import('./study-ui.ts')).study;
    click('hudStudy');
    check('the study panel opens (and the feel panel is closed)', !$<HTMLElement>('studyPanel').hidden && $<HTMLElement>('feelPanel').hidden);
    check('it explains the way and has one Start button', !!document.getElementById('studyStart') && /Start locks/.test($<HTMLElement>('studyBody').textContent ?? ''));
    [...document.querySelectorAll<HTMLButtonElement>('#studyBody .study-chip')].find((b) => b.textContent === 'Gun aiming')?.click();
    click('studyStart');
    check('Start puts the first candidate in force and the panel away, and the strip over the picture shows its number but not its values', $<HTMLElement>('studyPanel').hidden && !stripEl.hidden && stripEl.textContent?.includes('#01') === true && knobsNow() === describeKnobs(ROUND_1.candidates[0]!.set) && !stripEl.textContent?.includes('Smoothing 6'), `${stripEl.hidden} ${stripEl.textContent} ${knobsNow()}`);
    study.key('Digit7');
    check('a score given before there has been time with the mouse is not kept yet', keptNow().length === 0 && /noted/.test(stripEl.textContent ?? ''), stripEl.textContent ?? '');
    playFor(9);
    await until(() => keptNow().length === 1, 3000);
    check('it is saved by itself once there has been, with the scene and the sensitivity, and the next candidate is in force', keptNow().length === 1 && keptNow()[0]!.preset === 'r1-01' && keptNow()[0]!.score === 7 && keptNow()[0]!.scene === 'aim' && keptNow()[0]!.feel.degPerCount === sensStudy && stripEl.textContent?.includes('#02') === true && knobsNow() === describeKnobs(ROUND_1.candidates[1]!.set), JSON.stringify(keptNow()));
    release('Digit7');
    study.key('KeyH');
    check('"H" marks stopping as off, and the strip shows it', document.querySelector('.ss-chip[data-on="true"]')?.textContent?.includes('Stopping') === true);
    playFor(9);
    study.key('Digit4');
    check('with the time there, one key scores and moves on at once, with the mark', keptNow().length === 2 && keptNow()[1]!.preset === 'r1-02' && keptNow()[1]!.score === 4 && keptNow()[1]!.flags.stop === -1 && stripEl.textContent?.includes('#03') === true, JSON.stringify(keptNow()));
    release('Digit4', 'KeyH');
    await until(() => sentNow().length === 2, 5000);
    check('both ratings have reached the server', sentNow().length === 2, JSON.stringify(sentNow()));
    study.key('BracketLeft');
    check('"[" takes back the last score: it is dropped and that candidate is back, with its values in force', keptNow().length === 1 && stripEl.textContent?.includes('#02') === true && knobsNow() === describeKnobs(ROUND_1.candidates[1]!.set), JSON.stringify(keptNow()));
    study.key('BracketLeft');
    check('a key that is held counts once (a second undo would take back the first rating too)', keptNow().length === 1 && stripEl.textContent?.includes('#02') === true);
    release('BracketLeft');
    playFor(9);
    study.key('Digit9');
    check('rating it again keeps a new rating without the old mark', keptNow().length === 2 && keptNow()[1]!.score === 9 && keptNow()[1]!.flags.stop === undefined && stripEl.textContent?.includes('#03') === true, JSON.stringify(keptNow()));
    release('Digit9');
    study.key('BracketRight');
    check('"]" skips the candidate', stripEl.textContent?.includes('#04') === true && keptNow().length === 2);
    release('BracketRight');
    study.key('BracketLeft');
    check('and "[" takes the skip back', stripEl.textContent?.includes('#03') === true && keptNow().length === 2);
    release('BracketLeft');
    await until(() => keptNow().length === 2 && keptNow().every((r) => sentNow().includes(r.id)) && sentNow().length === 2, 5000);
    check('what was scored and kept is what the server has, the score that was taken back included', keptNow().every((r) => sentNow().includes(r.id)) && sentNow().length === 2, JSON.stringify(sentNow()));
    click('hudStudy');
    check('the list shows what was scored', document.querySelectorAll('#studyBody .study-list li').length === 2);
    click('studyReport');
    await until(() => /Analysis of/.test($<HTMLElement>('studyReportText').textContent ?? ''), 8000);
    // Both tries had 9 s with the mouse, so both count.
    check('the analysis comes back from its worker, in the language of the page', /Analysis of 2 ratings/.test($<HTMLElement>('studyReportText').textContent ?? ''), $<HTMLElement>('studyReportText').textContent ?? '');
    click('studyReportClose');
    click('studyEnd');
    check('finishing puts the earlier values back, leaves the sensitivity, and takes the strip away', knobsNow() === feelBefore && profile.mouse.degPerCount === sensStudy && !document.getElementById('studyResume') && stripEl.hidden, knobsNow());
    click('hudStudy');
    check('the study panel closes with its button', $<HTMLElement>('studyPanel').hidden);
    // Start asked for the mouse, which gives the picture the keyboard; nothing locked it here (that is what lets go of it), so it is let go by hand.
    view.blur();
    const pumps0 = inputLoop.pumps;
    await sleep(500);
    check('the input runs on its own timer, faster than the 60 Hz drawing', inputLoop.pumps - pumps0 >= 40, `${inputLoop.pumps - pumps0} in 500 ms`);
    click('hudOpts');
    await sleep(50);
    check('the options move into the player while its panel is open (in reach in full screen)', $<HTMLElement>('optPanelSlot').contains($<HTMLElement>('qualityPreset')) && !$<HTMLElement>('optSlot').contains($<HTMLElement>('qualityPreset')));
    const bright = $<HTMLInputElement>('lookBrightness');
    bright.value = '120';
    bright.dispatchEvent(new Event('input'));
    check('the picture look reaches the picture (brightness 120)', view.style.filter.includes('brightness(120%)') && picture.style.filter.includes('brightness(120%)'), picture.style.filter);
    click('lookReset');
    check('and goes back to nothing at all when reset', view.style.filter === 'none' && picture.style.filter === 'none', picture.style.filter);
    click('hudOpts');
    check('the options go back to their card when the panel closes', $<HTMLElement>('optSlot').contains($<HTMLElement>('qualityPreset')) && $<HTMLElement>('optPanel').hidden);
    click('hudFeel');
    click('hudOpts');
    check('one panel at a time: opening the options closes the mouse feel and gives its controls back to the card', !$<HTMLElement>('optPanel').hidden && $<HTMLElement>('feelPanel').hidden && $<HTMLElement>('feelSlot').contains($<HTMLElement>('feelBody')));
    check('while it plays the console card keeps to what is of use then (no add, no refresh)', $<HTMLElement>('sideTabConsole').dataset.live === 'true' && getComputedStyle($<HTMLElement>('addConsole')).display === 'none' && getComputedStyle($<HTMLElement>('ps5Refresh').parentElement!).display === 'none');
    click('hudMore');
    check('More opens its menu, closes the panel, and puts the focus on its first item', !$<HTMLElement>('hudMoreMenu').hidden && $<HTMLElement>('optPanel').hidden && $<HTMLElement>('hudMore').getAttribute('aria-expanded') === 'true' && document.activeElement === $('hudShot'));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true }));
    check('Esc closes the menu and gives the focus back to More', $<HTMLElement>('hudMoreMenu').hidden && document.activeElement === $('hudMore') && $<HTMLElement>('hudMore').getAttribute('aria-expanded') === 'false');
    click('hudMore');
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyT', bubbles: true, cancelable: true }));
    check('the key of an item (T, wide view) closes the menu too', $<HTMLElement>('hudMoreMenu').hidden && document.body.classList.contains('theater'));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyT', bubbles: true, cancelable: true }));
    click('hudMore');
    // The file that is saved, caught on its way out: it has to hold the console's picture (several colours), not an empty stage.
    const savedFiles: Blob[] = [];
    const makeUrl = URL.createObjectURL;
    URL.createObjectURL = (o: Blob | MediaSource): string => {
      if (o instanceof Blob) savedFiles.push(o);
      return makeUrl.call(URL, o);
    };
    click('hudShot');
    await until(() => toasts().includes('Screenshot'), 4000);
    URL.createObjectURL = makeUrl;
    check('a screenshot is made and said so', toasts().includes('Screenshot saved'), toasts());
    const shotColours = new Set<string>();
    if (savedFiles[0]) {
      const bitmap = await createImageBitmap(savedFiles[0]);
      const probe = new OffscreenCanvas(64, 36).getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
      probe.drawImage(bitmap, 0, 0, 64, 36);
      for (let x = 2; x < 64; x += 6) for (let y = 2; y < 36; y += 6) shotColours.add(probe.getImageData(x, y, 1, 1).data.slice(0, 3).join(','));
    }
    check('and the file holds the picture that was on the screen', shotColours.size >= 4, `${shotColours.size} colours in ${savedFiles[0]?.type ?? 'no file'}`);
    check('using an item of More closes the menu', $<HTMLElement>('hudMoreMenu').hidden);
    if (typeof MediaRecorder !== 'undefined' && typeof view.captureStream === 'function') {
      click('hudRecBtn');
      await sleep(1500);
      check('recording shows its mark while it runs, and the item says how to stop it', !$<HTMLElement>('hudRec').hidden && $<HTMLButtonElement>('hudRecBtn').getAttribute('aria-pressed') === 'true' && $('hudRecLabel').textContent === t('Stop recording'));
      click('hudRecBtn');
      await until(() => toasts().includes('Recording saved'), 6000);
      check('a clip is saved when the recording ends', toasts().includes('Recording saved') && $<HTMLElement>('hudRec').hidden, toasts());
    }
    const soundBefore = soundToggle.checked;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM', bubbles: true, cancelable: true }));
    check('M mutes when the game does not have the mouse', soundToggle.checked !== soundBefore);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM', bubbles: true, cancelable: true }));
    check('and unmutes', soundToggle.checked === soundBefore);
    // A key of the game is not the browser's as well, the repeats of a held key included (holding Tab moved the focus away).
    view.focus();
    const pressed = (code: string, repeat: boolean): boolean => {
      const e = new KeyboardEvent('keydown', { code, repeat, bubbles: true, cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const first = pressed('Tab', false);
    const held = pressed('Tab', true) && pressed('Space', true) && pressed('F5', true);
    const esc = pressed('Escape', false);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Tab', bubbles: true, cancelable: true }));
    view.blur();
    check('while the game has the keyboard the browser does not act on a key, held or not; Esc stays the browser\'s', document.activeElement !== view && first && held && !esc && !pressed('Tab', false), `first ${first}, held ${held}, esc ${esc}`);
    // A key held for the game is let go when the picture loses the keyboard inside the page (its key-up would go unseen).
    view.focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true }));
    await sleep(40);
    const heldW = state.leftY;
    $<HTMLButtonElement>('hudMore').focus();
    await until(() => state.leftY === 0, 1000); // the stick eases back over a few steps
    check('a key held on the picture is let go when the focus leaves it for the page', heldW < -0.9 && state.leftY === 0, `held ${heldW}, after the focus moved ${state.leftY}`);
    $<HTMLButtonElement>('hudMore').blur();
    // The key layout is a tab beside the mouse feel: a choice of three, kept with the account.
    const feelTab = (pane: string): void => document.querySelector<HTMLButtonElement>(`[role="tab"][aria-controls="${pane}"]`)!.click();
    feelTab('feelTabKeys');
    const styleNow = (): string => $<HTMLElement>('keyStyles').querySelector('[aria-pressed="true"]')?.getAttribute('data-style') ?? '';
    const sensKept = profile.mouse.degPerCount;
    $<HTMLElement>('keyStyles').querySelector<HTMLButtonElement>('[data-style="gta6"]')!.click();
    await sleep(80);
    check('the keyboard tab switches to the layout for GTA VI, and leaves the mouse alone', !$<HTMLElement>('feelTabKeys').hidden && $<HTMLElement>('feelTabFine').hidden && styleNow() === 'gta6' && profile.layers[0]!.bindings.KeyQ === 'btn:r1' && profile.mouse.degPerCount === sensKept && $<HTMLElement>('keyStyleEditor').hidden, `${styleNow()} ${profile.layers[0]!.bindings.KeyQ}`);
    const r2Keys = (): string => $<HTMLElement>('keyGuideList').querySelector('[data-pad="r2"] span')?.textContent ?? '';
    const r2OnFoot = r2Keys();
    engine.keyDown('KeyF');
    await sleep(60);
    engine.keyUp('KeyF');
    await sleep(600);
    const r2Driving = r2Keys();
    engine.keyDown('CapsLock');
    await sleep(60);
    engine.keyUp('CapsLock');
    await sleep(600);
    check('the guide shows the keys of now: R2 is the left click on foot, W after F (driving), the left click again after Caps Lock', r2OnFoot === 'Left click' && r2Driving === 'W' && r2Keys() === 'Left click', `${r2OnFoot} / ${r2Driving} / ${r2Keys()}`);
    $<HTMLElement>('keyStyles').querySelector<HTMLButtonElement>('[data-style="custom"]')!.click();
    await sleep(80);
    check('"My own" opens the editor, on the layout made by hand earlier (it was remembered while GTA VI was in use)', styleNow() === 'custom' && !$<HTMLElement>('keyStyleEditor').hidden && $<HTMLElement>('keyStyleEditor').querySelectorAll('.keymap-row').length > 10 && styleOf(profile) === 'custom', `${styleNow()} ${styleOf(profile)} ${$<HTMLElement>('keyStyleEditor').querySelectorAll('.keymap-row').length}`);
    $<HTMLElement>('keyStyles').querySelector<HTMLButtonElement>('[data-style="gta6"]')!.click();
    await sleep(1600);
    const keptOnServer = (await api('GET', '/api/settings')).data.settings as { profile: Profile } | null;
    check('the choice is kept with the account, and the panel says so', keptOnServer?.profile.layers[0]?.bindings.KeyQ === 'btn:r1' && /account/.test($<HTMLElement>('keyStyleSaved').textContent ?? ''), $<HTMLElement>('keyStyleSaved').textContent ?? '');
    $<HTMLElement>('keyStyles').querySelector<HTMLButtonElement>('[data-style="default"]')!.click();
    await sleep(80);
    feelTab('feelTabFine');
    check('"Default" puts the general layout back, and the first tab is the mouse feel again', styleOf(profile) === 'default' && !$<HTMLElement>('feelTabFine').hidden && $<HTMLElement>('feelTabKeys').hidden);
    // The key guide: under the picture, and what goes over the picture keeps off it.
    const box = (id: string): DOMRect => $<HTMLElement>(id).getBoundingClientRect();
    await sleep(100);
    const guideText = $<HTMLElement>('keyGuideList').textContent ?? '';
    check('the key guide is under the picture and names the keys', box('keyGuide').height > 20 && box('keyGuide').top >= box('game').bottom - 1 && /Space/.test(guideText) && /Left click/.test(guideText), `${box('keyGuide').top} vs ${box('game').bottom}: ${guideText}`);
    check('the key for getting into a car is in it', [...$<HTMLElement>('keyGuideList').querySelectorAll('.kg-item')].some((c) => c.querySelector('b')?.textContent === '△' && c.querySelector('span')?.textContent === 'F'), guideText);
    // The guide is a picture of the pad: a button is where it is on the controller. Measured at the mark of each button, in the page.
    const at = (id: string): { x: number; y: number } => {
      const r = $<HTMLElement>('keyGuideList').querySelector(`[data-pad="${id}"] b`)!.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= 2;
    check('the face buttons are in their diamond: △ over ✕, □ left of ○, the two pairs crossing', near(at('pyramid').x, at('cross').x) && at('pyramid').y < at('box').y && at('box').y < at('cross').y && near(at('box').y, at('moon').y) && at('box').x < at('pyramid').x && at('pyramid').x < at('moon').x, JSON.stringify(['pyramid', 'box', 'moon', 'cross'].map(at)));
    check('the D-pad is a cross on the left: ↑ over ↓, ← left of →', near(at('dpad_up').x, at('dpad_down').x) && at('dpad_up').y < at('dpad_left').y && at('dpad_left').y < at('dpad_down').y && near(at('dpad_left').y, at('dpad_right').y) && at('dpad_left').x < at('dpad_up').x && at('dpad_up').x < at('dpad_right').x && at('dpad_right').x < at('box').x, JSON.stringify(['dpad_up', 'dpad_left', 'dpad_right', 'dpad_down'].map(at)));
    check('the sticks are between them, the left one with its keys around it', at('dpad_right').x < at('left').x && at('left').x < at('right').x && at('right').x < at('box').x && [...$<HTMLElement>('keyGuideList').querySelectorAll('[data-pad="left"] .pm-key')].map((k) => k.textContent).join('') === 'WADS', JSON.stringify(['left', 'right'].map(at)));
    check('the shoulders are above them, L on the left and R on the right, with the system buttons between', at('l2').y < at('l1').y && at('l1').y < at('dpad_up').y && at('r2').y < at('r1').y && at('r1').y < at('pyramid').y && at('l1').x < at('share').x && at('share').x < at('touchpad').x && at('touchpad').x < at('options').x && at('options').x < at('r1').x && at('touchpad').y < at('ps').y, JSON.stringify(['l2', 'l1', 'share', 'touchpad', 'options', 'ps', 'r1', 'r2'].map(at)));
    check('the bar over the picture stops where the guide begins', box('hud').bottom <= box('keyGuide').top + 2, `${box('hud').bottom} vs ${box('keyGuide').top}`);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', bubbles: true, cancelable: true }));
    check('B hides the key guide, gives its room back, and remembers it', $<HTMLElement>('keyGuide').hidden && box('hud').height > 0 && localStorage.getItem('gtp.keyGuide') === '0' && getComputedStyle($<HTMLElement>('ps5Stage')).getPropertyValue('--kg-h').trim() === '0px', getComputedStyle($<HTMLElement>('ps5Stage')).getPropertyValue('--kg-h'));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', bubbles: true, cancelable: true }));
    await sleep(100);
    check('and B shows it again', !$<HTMLElement>('keyGuide').hidden && box('keyGuide').height > 20 && localStorage.getItem('gtp.keyGuide') === '1');
    click('hudFull');
    await sleep(400);
    // A headless browser has no person to have asked, so the real full screen may be refused: then the player covers the window.
    const covered = document.fullscreenElement !== null || document.body.classList.contains('stage-full');
    check('the full screen button puts the player over the whole screen', covered && $<HTMLButtonElement>('hudFull').getAttribute('aria-pressed') === 'true', document.fullscreenElement ? 'browser full screen' : 'covering the window');
    // In full screen the guide is a bar on top, the picture below it is a little smaller, and the bar over the picture starts under the guide.
    check('in full screen the key guide is a bar above the picture, which is made a little smaller', box('keyGuide').top <= 2 && box('game').top >= box('keyGuide').bottom - 1 && box('game').bottom <= innerHeight + 1 && box('game').height < innerHeight - 20 && box('keyGuide').height < innerHeight / 4, `guide ${box('keyGuide').top}-${box('keyGuide').bottom}, picture ${box('game').top}-${box('game').bottom} of ${innerHeight}`);
    check('and what goes over the picture starts under the guide', box('hud').top >= box('keyGuide').bottom - 2 && box('hud').top <= box('keyGuide').bottom + 2, `${box('hud').top} vs ${box('keyGuide').bottom}`);
    if (overlay) {
      const a = overlay.getBoundingClientRect();
      check('in full screen the worker\'s picture is still exactly over the stage', !overlay.hidden && Math.abs(a.left - box('game').left) < 0.5 && Math.abs(a.top - box('game').top) < 0.5 && Math.abs(a.width - box('game').width) < 0.5 && Math.abs(a.height - box('game').height) < 0.5, `${Math.round(a.width)}x${Math.round(a.height)} over ${Math.round(box('game').width)}x${Math.round(box('game').height)}`);
    }
    click('hudFull');
    await sleep(400);
    check('and the same button brings the page back', document.fullscreenElement === null && !document.body.classList.contains('stage-full') && $<HTMLButtonElement>('hudFull').getAttribute('aria-pressed') === 'false');
    click('themeBtn');
    const t1 = document.documentElement.dataset.theme;
    click('themeBtn');
    const t2 = document.documentElement.dataset.theme;
    click('themeBtn');
    check('the colour button goes light, dark, then back to the device', t1 === 'light' && t2 === 'dark' && document.documentElement.dataset.theme === undefined, `${t1} ${t2} ${document.documentElement.dataset.theme}`);
    // Settings: a pane has an address, the key layout panel links to one, and the search shows what matches from every pane
    // without taking a control out of its place (settings-logic.ts decides what; its rules are in test/settings-logic.test.ts).
    const panes = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.pane')];
    const paneUp = (id: string): boolean => !$<HTMLElement>('viewSettings').hidden && panes().filter((p) => !p.hidden).map((p) => p.id).join() === id && document.querySelector(`.subnav [data-pane="${id}"]`)?.getAttribute('aria-pressed') === 'true';
    const seen = (el: Element | null): boolean => !!el && el.getBoundingClientRect().height > 0;
    const rowOf = (id: string): Element | null => $<HTMLElement>(id).closest('label');
    const paneTitle = (id: string): Element | null => document.querySelector(`#${id} > .pane-title`);
    const searchFor = (text: string): void => {
      $<HTMLInputElement>('setSearch').value = text;
      $<HTMLInputElement>('setSearch').dispatchEvent(new Event('input', { bubbles: true }));
    };
    const toPs5 = (): void => document.querySelector<HTMLButtonElement>('.nav [data-view="ps5"]')!.click();
    location.hash = '#settings/mouse';
    await until(() => paneUp('paneMouse'), 1000);
    check('an address names a pane of Settings: #settings/mouse opens Mouse', paneUp('paneMouse'), location.hash);
    document.querySelector<HTMLButtonElement>('.subnav [data-pane="paneProfiles"]')!.click();
    check('choosing a pane writes it into the address', paneUp('paneProfiles') && location.hash === '#settings/profiles', location.hash);
    location.hash = '#settings';
    await sleep(60);
    check('#settings alone is still Settings, on the pane that was open', paneUp('paneProfiles'), location.hash);
    toPs5();
    click('hudKeys');
    const toKeys = document.querySelector<HTMLAnchorElement>('#keysPanel a[href="#settings/keys"]');
    toKeys?.click();
    await until(() => paneUp('paneKeys'), 1000);
    check('"Settings → Keys" in the key layout panel is a link, and it goes there', !!toKeys && paneUp('paneKeys') && location.hash === '#settings/keys' && $<HTMLElement>('keysPanel').hidden, location.hash);
    searchFor('SENSITIVITY');
    check('the search shows what matches from another pane under that pane\'s name, and hides the rest', seen(rowOf('degPerCount')) && seen(paneTitle('paneMouse')) && !seen(rowOf('curve')) && !seen($('keymap')) && $<HTMLElement>('paneKeys').hidden && !seen(paneTitle('paneKeys')), panes().filter((p) => !p.hidden).map((p) => p.id).join());
    const sensWas = profile.mouse.degPerCount;
    $<HTMLInputElement>('degPerCount').value = '0.08';
    $<HTMLInputElement>('degPerCount').dispatchEvent(new Event('input', { bubbles: true }));
    check('a control that was found works where it stands', profile.mouse.degPerCount === 0.08 && $<HTMLOutputElement>('o_degPerCount').textContent === '0.080', String(profile.mouse.degPerCount));
    mouseFeel.set({ degPerCount: sensWas });
    searchFor('zzzz');
    check('a search that finds nothing says so', seen($('setSearchEmpty')) && panes().every((p) => p.hidden));
    $<HTMLInputElement>('setSearch').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    check('Esc empties the search and gives back the pane that was open, with everything in it', $<HTMLInputElement>('setSearch').value === '' && paneUp('paneKeys') && seen($('keymap')) && !seen(paneTitle('paneKeys')) && document.querySelectorAll('.search-miss').length === 0 && !seen($('setSearchEmpty')) && location.hash === '#settings/keys', location.hash);
    toPs5();
    check('and the PS5 button leads back to the picture', !$<HTMLElement>('consolePanel').hidden && $<HTMLElement>('viewSettings').hidden && location.hash === '#ps5', location.hash);
    // The language: English until Korean is chosen. The words in the page, the ones the code draws, and the ones that are drawn once
    // and kept all follow, and nothing the page said is without its Korean.
    const navLab = (): string => document.querySelector('.nav [data-view="lab"] span')?.textContent ?? '';
    clearMissing();
    check('the page is in English by default', getLang() === 'en' && document.documentElement.lang === 'en' && navLab() === 'Practice range', navLab());
    click('langBtn');
    check('the language button turns the page Korean: words, attributes and the language of the page', getLang() === 'ko' && document.documentElement.lang === 'ko' && navLab() === translate('ko', 'Practice range') && localStorage.getItem('gtp.lang') === 'ko' && $<HTMLElement>('hudStudy').title === translate('ko', 'Mouse feel study: try settings and score them (L)'), `${navLab()} ${$<HTMLElement>('hudStudy').title}`);
    check('the key guide follows the language too', ($<HTMLElement>('keyGuideList').textContent ?? '').includes(translate('ko', 'Left click')) && $<HTMLElement>('keyGuideHide').title === translate('ko', 'Hide the key guide (B)'), $<HTMLElement>('keyGuideList').textContent ?? '');
    check('the button now offers the other language', $<HTMLElement>('langBtn').textContent === 'English' && document.querySelector('[data-lang-choice="ko"]')?.getAttribute('aria-pressed') === 'true');
    for (const id of ['hudStats', 'hudKeys', 'hudFeel', 'hudOpts']) {
      click(id);
      await sleep(30);
      click(id);
    }
    click('hudStudy');
    check('the study panel is drawn in Korean', ($<HTMLElement>('studyBody').textContent ?? '').includes(translate('ko', 'Start')) && !/Start locks/.test($<HTMLElement>('studyBody').textContent ?? ''), $<HTMLElement>('studyBody').textContent ?? '');
    click('studyStart');
    await sleep(60);
    const stripKo = document.querySelector<HTMLElement>('.study-strip')!;
    check('and so is the strip over the picture while it runs', (stripKo.textContent ?? '').includes(translate('ko', 'Slow aim')) && /[\uAC00-\uD7A3]/.test(stripKo.textContent ?? ''), stripKo.textContent ?? '');
    click('hudStudy');
    click('studyEnd');
    click('hudStudy');
    view.blur();
    const shortcuts = $<HTMLDialogElement>('shortcutsDialog');
    shortcuts.showModal();
    check('the shortcuts are in Korean', (shortcuts.textContent ?? '').includes(translate('ko', 'Shortcuts')), shortcuts.textContent?.slice(0, 80) ?? '');
    shortcuts.close();
    location.hash = '#settings/general';
    await until(() => paneUp('paneGeneral'), 1000);
    searchFor(translate('ko', 'Speed cap (°/s)'));
    check('the search reads the page in its language: the Korean name of a setting finds it, under the Korean name of its pane', seen(rowOf('maxTurnRate')) && !seen(rowOf('degPerCount')) && paneTitle('paneMouse')?.textContent === translate('ko', 'Mouse') && seen(paneTitle('paneMouse')), paneTitle('paneMouse')?.textContent ?? '');
    searchFor('');
    toPs5();
    check('nothing the page said had no Korean', missingKeys().length === 0, missingKeys().join(' | '));
    click('langBtn');
    check('and back: the button turns the page English again', getLang() === 'en' && document.documentElement.lang === 'en' && navLab() === 'Practice range' && $<HTMLElement>('langBtn').textContent === LANG_NAMES.ko && localStorage.getItem('gtp.lang') === 'en', navLab());
    engine.keyDown('KeyW');
    engine.mouseButton(0, true);
    await sleep(200);

    const codecLines: string[] = [];
    await codecChecks((name, ok, detail) => {
      if (!ok) pass = false;
      codecLines.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
    });
    lines.push(...codecLines);
  } catch (e) {
    check('run completed', false, String(e));
  }
  // The bridge accepts messages up to 64 KB, so only send the picture if it fits.
  client.sendJson({ type: 'e2e', pass, lines, frame: frame.length < 60000 ? frame : '' });
}

/**
 * Connect to the console, wait for decoded frames, and send a small picture of the canvas back to the bridge
 * (driven by tools/snap-console.mjs). For checking the real picture path in a real browser.
 *
 * It sends no input, unless asked with ?nudge=1: then it presses the d-pad down once and up once through the same
 * path a key press takes (ArrowDown and ArrowUp on the default profile), and takes a picture before, between and
 * after. One step down and one step back: enough to see the console react, and the selection ends where it began.
 */
async function runSnap(): Promise<void> {
  const lines: string[] = [];
  const frames: string[] = [];
  let pass = false;
  const small = document.createElement('canvas');
  small.width = 480;
  small.height = 270;
  const smallCtx = small.getContext('2d', { willReadFrequently: true })!;
  const shot = (): Uint8ClampedArray => {
    smallCtx.drawImage(picture, 0, 0, small.width, small.height);
    frames.push(small.toDataURL('image/jpeg', 0.55));
    return smallCtx.getImageData(0, 0, small.width, small.height).data;
  };
  /** Share of pixels that differ clearly between two pictures, in percent. */
  const changed = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) > 48) n++;
    return (n / (a.length / 4)) * 100;
  };
  try {
    setMode('console', false);
    await hevcChecked; // ?codec=hevc asks for it only once the browser has said it can play it
    connectConsole();
    await until(() => client.state === 'ready' || client.state === 'closed', 25000);
    lines.push(`link state: ${client.state}${client.detail ? ` (${client.detail})` : ''}`);
    await until(() => player.decoded >= 45, 15000);
    lines.push(`frames decoded ${player.decoded}, dropped ${player.dropped}, received ${client.fpsIn} fps / ${client.kbpsIn} kbit/s`);
    lines.push(`canvas ${picture.width}x${picture.height}${overlay ? ' (drawn by a worker)' : ''}`);
    pass = player.decoded > 0;
    const before = shot();
    // ?latency=N: from an input to the picture changing, N times. A d-pad press down, then up, and so on, on a screen
    // where that moves a selection (a menu): the time until the first shown frame that differs from the one before
    // the press. It contains everything a person waits for except the display's own scan-out: the page's input loop,
    // the way to the console and back, the console itself, decoding and the playout delay.
    const tries = Number(params.get('latency') ?? 0);
    if (tries > 0 && pass) {
      const probe = document.createElement('canvas');
      probe.width = 96;
      probe.height = 54;
      const probeCtx = probe.getContext('2d', { willReadFrequently: true })!;
      const grab = (): Uint8ClampedArray => {
        probeCtx.drawImage(picture, 0, 0, probe.width, probe.height);
        return probeCtx.getImageData(0, 0, probe.width, probe.height).data;
      };
      const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
      const times: number[] = [];
      const delays: number[] = [];
      let missed = 0;
      for (let i = 0; i < tries; i++) {
        await sleep(700 + Math.random() * 300); // let the picture settle, and do not always start at the same moment of a frame
        const base = grab();
        let noise = 0;
        for (let k = 0; k < 6; k++) {
          await nextFrame();
          noise = Math.max(noise, changed(base, grab()));
        }
        const code = i % 2 === 0 ? 'ArrowDown' : 'ArrowUp';
        const t0 = performance.now();
        engine.keyDown(code);
        setTimeout(() => engine.keyUp(code), 100);
        let t1 = 0;
        let delayThen = 0;
        while (performance.now() - t0 < 2000) {
          await nextFrame();
          if (changed(base, grab()) > noise + 0.4) {
            const at = performance.now();
            delayThen = player.playout.delayMs;
            // A moved selection stays moved; a menu's own animation passing by does not. The first run on a real PS5
            // counted changes 15 ms after the press, sooner than a console can answer at all.
            let stays = true;
            for (let k = 0; k < 3 && stays; k++) {
              await nextFrame();
              stays = changed(base, grab()) > noise + 0.4;
            }
            if (stays) {
              t1 = at;
              break;
            }
          }
        }
        if (t1 > 0) {
          times.push(t1 - t0);
          delays.push(delayThen);
        } else missed++;
      }
      times.sort((a, b) => a - b);
      const at = (p: number): string => (times.length ? times[Math.min(times.length - 1, Math.floor(p * times.length))]!.toFixed(0) : '-');
      lines.push(`input to picture, ${times.length} of ${tries} presses seen: median ${at(0.5)} ms, fastest ${at(0)} ms, 90% within ${at(0.9)} ms, slowest ${at(0.999)} ms${missed ? ` (${missed} presses changed nothing: is this a screen where the d-pad moves something?)` : ''}`);
      const meanDelay = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : 0;
      lines.push(`  with playout '${player.playout.mode}'${params.get('quick') === '0' ? ' (the minute\'s delay kept while pressing)' : ''}: pacing delay when the change was seen ${meanDelay.toFixed(1)} ms on average, ${player.playout.delayMs.toFixed(0)} ms at the end; the page's own round trip to the bridge ${client.rttMs.toFixed(0)} ms`);
    }
    // ?keys=...: a script of inputs for reaching a scene on a real console (a game, for its rumble): web/snap-script.ts.
    for (const step of parseKeyScript(params.get('keys'))) {
      if (step.kind === 'wait') await sleep(step.ms);
      else if (step.kind === 'shot') shot();
      else if (step.kind === 'mouse') {
        engine.mouseButton(step.button, true);
        await sleep(150);
        engine.mouseButton(step.button, false);
        await sleep(400);
      } else {
        engine.keyDown(step.code);
        await sleep(step.kind === 'hold' ? step.ms : 150);
        engine.keyUp(step.code);
        await sleep(step.kind === 'hold' ? 300 : 600);
      }
    }
    if (params.has('keys')) lines.push(`keys done; rumble so far: ${rumble.received} messages, strongest motor ${rumble.strongest} of 255`);
    // ?watch=N: keep watching for N seconds. The page reports what went on the screen to the bridge once a second.
    const watch = Number(params.get('watch') ?? 0);
    if (watch > 0 && pass) {
      await sleep(watch * 1000);
      lines.push(`watched ${watch} s with playout '${player.playout.mode}'${player.playoutOptions.fixedDelayMs !== undefined ? ' (fixed delay)' : ''}: delay in use ${player.playout.delayMs.toFixed(1)} ms, frame interval ${player.playout.intervalMs.toFixed(3)} ms, latest frame in the last minute ${player.playout.worstLateMs.toFixed(1)} ms late`);
      lines.push(`hitches seen on the screen: ${hitchesSeen}; frames decoded ${player.decoded}, dropped ${player.dropped}`);
      // What can only be seen with a real console: which codec it sent, the sound against the picture, its rumble.
      lines.push(`codec ${streamCodec || '?'}, hardware decoding ${streamHardware === null ? 'unknown' : streamHardware ? 'yes' : 'no'}`);
      const a = audio.stats;
      const target = audioTargetMs({ pacingMs: player.playout.delayMs, decodeMs: typicalDecode.ms, refreshMs: player.refreshMs, ...audio.outputLatency });
      lines.push(`sound: ${a.state}${a.reason ? ` (${a.reason})` : ''}, ${a.decoded} decoded, ${a.frames} frames, ${a.concealed} concealed, ${a.dropped} dropped, ${a.underruns} underruns, ${a.errors} errors; held ${a.delayMs.toFixed(0)} ms against a target of ${target.toFixed(0)} ms (picture pacing ${player.playout.delayMs.toFixed(0)} ms, decode ${typicalDecode.ms.toFixed(1)} ms, output latency ${((audio.outputLatency.outputLatencySec ?? audio.outputLatency.baseLatencySec ?? 0) * 1000).toFixed(0)} ms)`);
      lines.push(`rumble: ${rumble.received} messages from the console, strongest motor ${rumble.strongest} of 255`);
    }
    if (params.has('nudge') && pass) {
      const tap = async (code: string): Promise<void> => {
        engine.keyDown(code);
        await sleep(120);
        engine.keyUp(code);
        await sleep(1200);
      };
      await sleep(600);
      const still = shot();
      frames.pop();
      await tap('ArrowDown');
      const moved = shot();
      await tap('ArrowUp');
      const back = shot();
      const noise = changed(before, still);
      const down = changed(still, moved);
      const returned = changed(still, back);
      lines.push(`picture change with no input: ${noise.toFixed(2)}% of pixels`);
      lines.push(`after d-pad down: ${down.toFixed(2)}% of pixels changed`);
      lines.push(`after d-pad up again: ${returned.toFixed(2)}% differ from the start`);
      const reacted = down > noise + 0.3 && returned < down / 2;
      lines.push(reacted ? 'ok   the console reacted to the input, and the selection went back' : 'FAIL no clear reaction to the input in the picture');
      pass = reacted;
    }
  } catch (e) {
    lines.push(`error: ${String(e)}`);
  }
  // The message to the bridge has room for about 56 kB of pictures: the latest ones are kept (where a ?keys script got to).
  client.sendJson({ type: 'e2e', pass, lines, frames: latestThatFit(frames, 56000) });
}

// ?touchpreview=1 shows the touch controls without a console, for looking at the layout on a phone or in a small window.
if (params.has('touchpreview')) touch.show(true);
if (params.has('snap')) void runSnap();
/**
 * ?e2e=look: the measuring of a game's response to the right stick (calibrate-console.ts), driven through its panel
 * against a made-up game behind the bridge (tools/e2e-look.mjs). Reports what the panel found and what it put in the profile.
 */
async function runLookE2e(): Promise<void> {
  const lines: string[] = [];
  let pass = true;
  const check = (name: string, ok: boolean, detail = ''): void => {
    if (!ok) pass = false;
    lines.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  };
  const win = window as unknown as { __lastCalibration?: unknown };
  const text = (id: string): string => $<HTMLElement>(id).textContent ?? '';
  let result: unknown = null;
  let applied: unknown = null;
  try {
    setMode('console', false);
    client.connect(bridgeUrl.value, bridgeToken, consoleMac, chosenQuality(), false);
    await until(() => client.state === 'ready', 5000);
    await until(() => player.decoded >= 20, 8000);
    check('connected, and the picture arrives', client.state === 'ready' && player.decoded >= 20, `${player.decoded} frames`);
    if (overlay) check('the picture is drawn by a worker, on its own canvas over the stage', player instanceof WorkerVideoPlayer && !overlay.hidden);
    $<HTMLButtonElement>('consoleCalibrate').click();
    check('the panel started the measurement', $<HTMLButtonElement>('consoleCalibrate').disabled && !$<HTMLButtonElement>('consoleCalibrateStop').hidden);
    await until(() => win.__lastCalibration !== undefined || (!$<HTMLButtonElement>('consoleCalibrate').disabled && text('consoleCalibrateStatus') !== ''), 150000);
    result = win.__lastCalibration ?? null;
    check('the measurement finished', result !== null, text('consoleCalibrateStatus'));
    check('the panel shows the result and a picture of the table', text('consoleCalibrateResult').includes('dead zone') && $<HTMLElement>('consoleCalibratePlot').innerHTML.includes('<polyline'));
    check('the pad is the keyboard\'s and mouse\'s again afterwards', !$<HTMLButtonElement>('consoleCalibrate').disabled && $<HTMLButtonElement>('consoleCalibrateStop').hidden);
    const before = JSON.stringify(profile.calibration);
    $<HTMLButtonElement>('consoleCalibrateApply').click();
    applied = { calibration: profile.calibration, inGame: profile.inGame };
    check('"apply" puts the table in the profile', profile.calibration.horizontal !== null && JSON.stringify(profile.calibration) !== before);
    const valid = validateProfile(JSON.parse(JSON.stringify(profile)));
    check('and the profile still passes its own validation', valid.ok, valid.ok ? '' : valid.errors.join('; '));
  } catch (e) {
    check('no error', false, String(e));
  }
  client.sendJson({ type: 'e2e', pass, lines, result, applied, status: text('consoleCalibrateStatus') });
}

if (params.get('e2e') === 'look') void runLookE2e();
else if (params.has('e2e')) void runE2e();
if (params.has('autoconnect') && mode === 'console') connectConsole();
