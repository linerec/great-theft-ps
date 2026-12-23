// SPDX-License-Identifier: AGPL-3.0-only
//
// The pad on a touch screen: draws the controls over the picture and follows the fingers. What the fingers mean is
// decided in src/engine/touchpad.ts; this file is the part that needs a browser.
//
// Built for a phone held sideways. The picture fills the screen and the controls lie over it:
//   left    L2 L1 at the top, the d-pad under them, the left stick wherever the thumb lands below that, L3
//   right   R2 R1 at the top, the four face buttons at the bottom, R3; dragging anywhere else turns the camera
//   top     CREATE, the touchpad button, OPTIONS, PS, and a menu
// Nothing here depends on the phone's make: pointer events, CSS that keeps clear of the notch and the home bar,
// no zooming or scrolling while playing, and the screen kept awake where the browser can do that.

import { TouchPad, type TouchControl } from '../src/engine/touchpad.ts';
import { onLang, t } from '../src/i18n/index.ts';
import { COACH_KEY, COACH_MS, coachDue } from './touch-hints.ts';
import { readTouchLook, SEE_MIN, SIZE_FACTOR, TOUCH_LOOK_KEY, type TouchSize } from './touch-look.ts';

interface ControlSpec {
  c: TouchControl;
  /** The word on it, or the mark (`#i-…` of index.html): drawn, because the characters for them differ from phone to phone. */
  label: string;
  cls: string;
}

const CONTROLS: ControlSpec[] = [
  { c: 'l2', label: 'L2', cls: 'tc-shoulder tc-l2' },
  { c: 'l1', label: 'L1', cls: 'tc-shoulder tc-l1' },
  { c: 'r2', label: 'R2', cls: 'tc-shoulder tc-r2' },
  { c: 'r1', label: 'R1', cls: 'tc-shoulder tc-r1' },
  { c: 'dpad_up', label: '#i-pad-up', cls: 'tc-dpad tc-du' },
  { c: 'dpad_down', label: '#i-pad-down', cls: 'tc-dpad tc-dd' },
  { c: 'dpad_left', label: '#i-pad-left', cls: 'tc-dpad tc-dl' },
  { c: 'dpad_right', label: '#i-pad-right', cls: 'tc-dpad tc-dr' },
  { c: 'pyramid', label: '#i-pad-triangle', cls: 'tc-face tc-fu' },
  { c: 'cross', label: '#i-pad-cross', cls: 'tc-face tc-fd' },
  { c: 'box', label: '#i-pad-square', cls: 'tc-face tc-fl' },
  { c: 'moon', label: '#i-pad-circle', cls: 'tc-face tc-fr' },
  { c: 'l3', label: 'L3', cls: 'tc-small tc-l3' },
  { c: 'r3', label: 'R3', cls: 'tc-small tc-r3' },
  { c: 'share', label: 'CREATE', cls: 'tc-pill tc-create' },
  { c: 'touchpad', label: '#i-touchpad', cls: 'tc-pill tc-touchpad' },
  { c: 'options', label: 'OPTIONS', cls: 'tc-pill tc-options' },
  { c: 'ps', label: 'PS', cls: 'tc-pill tc-ps' },
];

export interface TouchUi {
  pad: TouchPad;
  /** Show or hide the controls (and everything that goes with playing by touch). */
  show(on: boolean): void;
  readonly shown: boolean;
  /** A controller is connected: its buttons do what the drawn ones do, so those go (the menu stays), and come back with it gone. */
  setController(on: boolean): void;
  /** The first line of the menu: a plain word for the signal, and the numbers (delay, hitches) smaller after it. */
  setStatus(word: string, detail?: string): void;
}

export interface TouchHost {
  /** Called when the person asks to disconnect from the menu. */
  onDisconnect(): void;
  /** Called when the person turns the touch controls off from the menu. */
  onHide(): void;
  /** Full screen on or off, from the menu (left out: no such button). */
  onFullscreen?: () => void;
  /** The sound: whether it is on, a way to switch it, and a line saying how it is doing. Left out, the menu has no sound button. */
  sound?: { isOn(): boolean; set(on: boolean): void; note(): string };
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text) e.textContent = text;
  return e;
};

/** A mark from the page's drawings (index.html). */
function mark(id: string): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', id);
  svg.append(use);
  return svg;
}

function stored(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
}

export function mountTouch(layer: HTMLElement, host: TouchHost): TouchUi {
  const pad = new TouchPad({ stickRadius: 60, lookScale: stored('gtp.touch.look', 4) });
  let shown = false;

  const buttons = new Map<TouchControl, HTMLElement>();
  for (const spec of CONTROLS) {
    const b = el('div', `tc ${spec.cls}`);
    b.append(spec.label.startsWith('#') ? mark(spec.label) : spec.label);
    b.dataset.c = spec.c;
    b.setAttribute('role', 'button');
    b.setAttribute('aria-label', spec.c);
    buttons.set(spec.c, b);
    layer.append(b);
  }
  const base = el('div', 'tc-stick-base');
  const knob = el('div', 'tc-stick-knob');
  base.hidden = true;
  base.append(knob);
  // Faint rings where the stick and the look area are: the stick is drawn only under a thumb, so nothing showed that the
  // empty halves of the screen do anything. The first time, a word in each says what (coachDue, for three seconds).
  const ghostMove = el('div', 'tc-ghost tc-ghost-move');
  const ghostLook = el('div', 'tc-ghost tc-ghost-look');
  const coachMove = el('span', 'tc-coach');
  const coachLook = el('span', 'tc-coach');
  ghostMove.append(coachMove);
  ghostLook.append(coachLook);
  layer.append(ghostMove, ghostLook, base);
  let coachTimer: ReturnType<typeof setTimeout> | undefined;
  const coach = (): void => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(COACH_KEY);
      if (coachDue(stored)) localStorage.setItem(COACH_KEY, '1');
    } catch {
      /* not remembered: then the marks come each time, which does no harm */
    }
    if (!coachDue(stored)) return;
    layer.classList.add('coaching');
    clearTimeout(coachTimer);
    coachTimer = setTimeout(() => layer.classList.remove('coaching'), COACH_MS);
  };

  // The menu: the few things needed while playing with no other page element in reach. The signal, then a row for each thing
  // that can be set (each works at once, with the game in view), then what ends or changes the way of playing.
  const menuButton = el('button', 'tc-menu');
  menuButton.type = 'button';
  menuButton.append(mark('#i-more'));
  const panel = el('div', 'tc-panel');
  panel.hidden = true;
  const status = el('p', 'tc-status');
  const statusWord = el('b', 'tc-status-word');
  const statusDetail = el('span', 'tc-status-detail');
  statusDetail.hidden = true;
  status.append(statusWord, statusDetail);
  /** A row of the menu: its name, and what sets it. */
  const row = (...parts: HTMLElement[]): { row: HTMLElement; name: HTMLElement } => {
    const name = el('span', 'tc-name');
    const r = el('div', 'tc-row');
    r.append(name, ...parts);
    return { row: r, name };
  };

  // A member's minutes (account-ui.ts says them), and the way to ask for more: the header with both is not in reach here.
  const timeValue = el('span', 'tc-value');
  const askMore = el('button', 'btn small');
  askMore.type = 'button';
  const time = row(timeValue, askMore);
  time.row.hidden = true;
  time.row.classList.add('tc-time');
  askMore.addEventListener('click', () => document.dispatchEvent(new CustomEvent('gtp:ask-time')));
  let timeNow: { text: string; canAsk: boolean; asked: boolean } | null = null;
  const showTime = (): void => {
    time.row.hidden = timeNow === null;
    timeValue.textContent = timeNow?.text ?? '';
    askMore.hidden = !timeNow?.canAsk;
    askMore.disabled = timeNow?.asked === true;
    askMore.textContent = timeNow?.asked ? t('Asked for more time') : t('Ask for more time');
  };
  document.addEventListener('gtp:time', (e) => {
    timeNow = (e as CustomEvent<typeof timeNow>).detail;
    showTime();
  });

  const slower = el('button', 'btn small tc-step', '−');
  const faster = el('button', 'btn small tc-step', '+');
  const lookValue = el('span', 'tc-value');
  slower.type = faster.type = 'button';
  const showLook = (): void => void (lookValue.textContent = pad.options.lookScale.toFixed(1));
  const setLook = (v: number): void => {
    pad.options.lookScale = Math.min(12, Math.max(1, Math.round(v * 2) / 2));
    try {
      localStorage.setItem('gtp.touch.look', String(pad.options.lookScale));
    } catch {
      /* not remembered */
    }
    showLook();
  };
  slower.addEventListener('click', () => setLook(pad.options.lookScale - 0.5));
  faster.addEventListener('click', () => setLook(pad.options.lookScale + 0.5));
  const lookRow = row(slower, lookValue, faster);

  // How much of the buttons is seen, and how large they are (touch-look.ts).
  let kept: string | null = null;
  try {
    kept = localStorage.getItem(TOUCH_LOOK_KEY);
  } catch {
    /* storage may be blocked: the usual look */
  }
  const look = readTouchLook(kept);
  const see = el('input', '');
  see.type = 'range';
  see.min = String(SEE_MIN);
  see.max = '100';
  see.step = '5';
  const seeRow = row(see);
  const sizes = el('div', 'seg');
  sizes.setAttribute('role', 'group');
  const sizeButtons = new Map<TouchSize, HTMLButtonElement>();
  for (const size of Object.keys(SIZE_FACTOR) as TouchSize[]) {
    const b = el('button', '');
    b.type = 'button';
    b.addEventListener('click', () => {
      look.size = size;
      applyLook(true);
    });
    sizeButtons.set(size, b);
    sizes.append(b);
  }
  const sizeRow = row(sizes);
  const applyLook = (remember = false): void => {
    layer.style.setProperty('--see', String(look.see / 100));
    layer.style.setProperty('--k', String(SIZE_FACTOR[look.size]));
    see.value = String(look.see);
    for (const [size, b] of sizeButtons) b.setAttribute('aria-pressed', String(size === look.size));
    if (!remember) return;
    try {
      localStorage.setItem(TOUCH_LOOK_KEY, JSON.stringify(look));
    } catch {
      /* not remembered */
    }
  };
  see.addEventListener('input', () => {
    look.see = Number(see.value);
    applyLook(true);
  });
  applyLook();

  const soundSwitch = el('label', 'switch');
  const soundBox = el('input', '');
  soundBox.type = 'checkbox';
  soundSwitch.append(soundBox);
  const soundRow = row(soundSwitch);
  const soundNote = el('p', 'tc-tip tc-note');
  const showSound = (): void => {
    if (!host.sound) return;
    soundBox.checked = host.sound.isOn();
    soundNote.textContent = host.sound.note();
    soundNote.hidden = !soundNote.textContent;
  };
  soundBox.addEventListener('change', () => {
    host.sound?.set(soundBox.checked);
    showSound();
  });

  const actions = el('div', 'tc-actions');
  const disconnect = el('button', 'btn small tc-danger'); // ends the game: not to be taken for one of the others
  const hide = el('button', 'btn small');
  const close = el('button', 'btn small');
  const full = el('button', 'btn small');
  disconnect.type = hide.type = close.type = full.type = 'button';
  full.addEventListener('click', () => {
    panel.hidden = true;
    host.onFullscreen?.();
  });
  disconnect.addEventListener('click', () => {
    panel.hidden = true;
    host.onDisconnect();
  });
  hide.addEventListener('click', () => {
    panel.hidden = true;
    host.onHide();
  });
  close.addEventListener('click', () => (panel.hidden = true));
  actions.append(...(host.onFullscreen ? [full] : []), hide, close, disconnect);
  const tip = el('p', 'tc-tip');
  panel.append(status, time.row, lookRow.row, seeRow.row, sizeRow.row, ...(host.sound ? [soundRow.row, soundNote] : []), actions, tip);
  menuButton.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    showLook();
    showSound();
  });
  layer.append(menuButton, panel);

  // The words of the menu are put in here, and again whenever the language changes (the menu is built once). What changes
  // while it is open (the sensitivity, the sound button) is drawn only when it is open, as it is when it is opened.
  const paintWords = (): void => {
    menuButton.setAttribute('aria-label', t('Menu'));
    lookRow.name.textContent = t('Look sensitivity');
    slower.setAttribute('aria-label', t('Look slower'));
    faster.setAttribute('aria-label', t('Look faster'));
    seeRow.name.textContent = t('Button visibility');
    see.setAttribute('aria-label', t('Button visibility'));
    sizeRow.name.textContent = t('Button size');
    sizes.setAttribute('aria-label', t('Button size'));
    sizeButtons.get('small')!.textContent = t('Small');
    sizeButtons.get('medium')!.textContent = t('Medium');
    sizeButtons.get('large')!.textContent = t('Large');
    time.name.textContent = t('Time left today');
    showTime();
    soundRow.name.textContent = t('Sound');
    soundBox.setAttribute('aria-label', t('Sound'));
    disconnect.textContent = t('Disconnect');
    hide.textContent = t('Turn off touch pad');
    close.textContent = t('Close');
    full.textContent = t('Full screen');
    coachMove.textContent = t('Drag here to move');
    coachLook.textContent = t('Drag here to look');
    tip.textContent = t('Empty left side = left stick; drag on the empty right side to look around. For full screen, in Safari use Share → "Add to Home Screen".');
    if (!panel.hidden) {
      showLook();
      showSound();
    }
  };
  paintWords();
  onLang(paintWords);
  // In full screen the same button takes the page back: it says so (it said "Full screen" either way, and there was no
  // other way back from the touch pad).
  let fullOn = false;
  const paintFull = (): void => void (full.textContent = fullOn ? t('Exit full screen') : t('Full screen'));
  onLang(paintFull);
  document.addEventListener('gtp:full', (e) => {
    fullOn = !!(e as CustomEvent<{ on?: boolean }>).detail?.on;
    paintFull();
  });

  const controlAt = (x: number, y: number): TouchControl | null => {
    const hit = document.elementFromPoint(x, y);
    const c = hit instanceof Element ? hit.closest<HTMLElement>('[data-c]')?.dataset.c : undefined; // the mark on a button is an SVG, not an HTMLElement
    return (c as TouchControl | undefined) ?? null;
  };

  const redraw = (): void => {
    const pressed = new Set(pad.pressed);
    for (const [c, b] of buttons) b.classList.toggle('on', pressed.has(c));
    const s = pad.stick;
    base.hidden = !s;
    ghostMove.hidden = !!s; // the real stick is up: its ring would be a second one
    if (s) {
      const box = layer.getBoundingClientRect();
      base.style.left = `${s.cx - box.left}px`;
      base.style.top = `${s.cy - box.top}px`;
      const dx = s.x - s.cx;
      const dy = s.y - s.cy;
      const far = Math.hypot(dx, dy);
      const k = far > pad.options.stickRadius ? pad.options.stickRadius / far : 1;
      knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
    }
  };

  const ours = (e: PointerEvent): boolean => !(e.target instanceof Element && e.target.closest('.tc-menu, .tc-panel'));
  layer.addEventListener('pointerdown', (e) => {
    if (!ours(e)) return;
    e.preventDefault();
    panel.hidden = true;
    try {
      layer.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer is already gone */
    }
    const c = controlAt(e.clientX, e.clientY);
    pad.down(e.pointerId, e.clientX, e.clientY, layer.clientWidth, c);
    if (c) navigator.vibrate?.(8); // a small tick where the phone can do it (not on iPhone)
    redraw();
  });
  layer.addEventListener('pointermove', (e) => {
    if (!pad.active) return;
    e.preventDefault();
    // A phone can deliver several positions in one event; the last one is where the finger is.
    pad.move(e.pointerId, e.clientX, e.clientY, controlAt(e.clientX, e.clientY));
    redraw();
  });
  const lift = (e: PointerEvent): void => {
    pad.up(e.pointerId);
    redraw();
  };
  layer.addEventListener('pointerup', lift);
  layer.addEventListener('pointercancel', lift);
  layer.addEventListener('lostpointercapture', lift);
  // No zooming, no text selection, no long-press menu while playing.
  for (const type of ['gesturestart', 'gesturechange', 'contextmenu', 'dblclick', 'selectstart'] as const) {
    layer.addEventListener(type, (e) => e.preventDefault());
  }
  layer.addEventListener('touchmove', (e) => {
    if (!(e.target instanceof Element && e.target.closest('.tc-panel'))) e.preventDefault(); // the menu scrolls on a low screen, and its slider slides
  }, { passive: false });

  // Keep the screen on while the controls are up. Not every browser can; then the phone's own setting decides.
  let wake: { release(): Promise<void> } | null = null;
  const keepAwake = async (): Promise<void> => {
    try {
      const lock = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
      if (shown && lock && document.visibilityState === 'visible') wake = await lock.request('screen');
    } catch {
      /* refused (low power mode, or not supported): nothing to do about it here */
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void keepAwake();
    else pad.releaseAll();
  });

  return {
    pad,
    get shown() {
      return shown;
    },
    show(on: boolean): void {
      if (on === shown) return;
      shown = on;
      layer.hidden = !on;
      document.body.classList.toggle('touch-live', on);
      if (on) {
        void keepAwake();
        coach();
      } else {
        clearTimeout(coachTimer);
        layer.classList.remove('coaching');
        pad.releaseAll();
        panel.hidden = true;
        redraw();
        void wake?.release().catch(() => {});
        wake = null;
      }
    },
    setController(on: boolean): void {
      layer.classList.toggle('with-pad', on);
      if (on) {
        pad.releaseAll();
        redraw();
      }
    },
    setStatus(word: string, detail = ''): void {
      statusWord.textContent = word;
      statusDetail.textContent = detail;
      statusDetail.hidden = !detail;
    },
  };
}

/** Does this device look like one that is used by touch? */
export function prefersTouch(): boolean {
  try {
    return matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0;
  } catch {
    return false;
  }
}
