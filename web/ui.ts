// SPDX-License-Identifier: AGPL-3.0-only
//
// Small things every part of the page uses: short messages that fade by themselves (toasts), settings kept in this
// browser, the light/dark choice, and a way to close a pop-up by clicking away from it.

import { N_ } from '../src/i18n/index.ts';

// ------------------------------------------------------------------ settings kept in this browser

/** A saved text, or the fallback when there is none or the browser will not say (private windows, blocked storage). */
export function saved(key: string, fallback = ''): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not remembered: the page works the same until it is closed */
  }
}

// ------------------------------------------------------------------ tabs

/**
 * Tabs in a card: each `[role=tab]` in `list` shows the element its `aria-controls` names and hides the others. The tab
 * chosen last is remembered per list (`data-tabs`), so a card opens on the part the person was using. Arrow keys move
 * between the tabs, as a tab list is expected to. Returns the way to choose a tab from code.
 */
export function wireTabs(list: HTMLElement): (index: number) => void {
  const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const key = `gtp.tab.${list.dataset.tabs ?? ''}`;
  const choose = (index: number, focus = false): void => {
    const i = Math.max(0, Math.min(tabs.length - 1, index));
    tabs.forEach((tab, k) => {
      const on = k === i;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      const pane = document.getElementById(tab.getAttribute('aria-controls') ?? '');
      if (pane) pane.hidden = !on;
    });
    if (focus) tabs[i]?.focus();
    save(key, String(i));
  };
  tabs.forEach((tab, k) => {
    tab.addEventListener('click', () => choose(k));
    tab.addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (step === 0) return;
      e.preventDefault();
      choose((k + step + tabs.length) % tabs.length, true);
    });
  });
  const kept = Number(saved(key, '0'));
  choose(Number.isInteger(kept) ? kept : 0);
  return (index) => choose(index);
}

// ------------------------------------------------------------------ toasts

export type ToastKind = 'info' | 'ok' | 'warn' | 'err';

/** Where toasts go: the page's own place, or, in full screen, inside the full-screen element (only that is shown then). */
function toastBox(): HTMLElement | null {
  const full = (document.fullscreenElement ?? (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement) as HTMLElement | null;
  if (full && full !== document.documentElement) {
    let box = full.querySelector<HTMLElement>(':scope > .toasts');
    if (!box) {
      box = document.createElement('div');
      box.className = 'toasts in-player';
      box.setAttribute('role', 'status');
      full.append(box);
    }
    return box;
  }
  return document.getElementById('toasts');
}

/**
 * A short message at the bottom of the page: for what happened (a screenshot was saved, a controller was found, five
 * minutes are left), not for what must be answered. It stays `ms` milliseconds, longer for warnings.
 */
export function toast(text: string, kind: ToastKind = 'info', ms = kind === 'warn' || kind === 'err' ? 6000 : 3200): void {
  const box = toastBox();
  if (!box) return;
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  box.append(t);
  // Never more than four at once: the oldest goes.
  while (box.children.length > 4) box.firstElementChild?.remove();
  setTimeout(() => {
    t.classList.add('leaving');
    setTimeout(() => t.remove(), 260);
  }, ms);
}

/**
 * A message with one thing to press: an offer the person can take or leave (it goes away by itself, and leaving it is
 * the answer "no"). Never for what must be answered.
 */
export function toastOffer(text: string, label: string, run: () => void, ms = 14_000): void {
  const box = toastBox();
  if (!box) return;
  const el = document.createElement('div');
  el.className = 'toast warn offer';
  const words = document.createElement('span');
  words.textContent = text;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small';
  button.textContent = label;
  const leave = (): void => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 260);
  };
  button.addEventListener('click', () => {
    leave();
    run();
  });
  el.append(words, button);
  box.append(el);
  while (box.children.length > 4) box.firstElementChild?.remove();
  setTimeout(leave, ms);
}

// ------------------------------------------------------------------ light and dark

export type Theme = 'auto' | 'light' | 'dark';
const THEMES: Theme[] = ['auto', 'light', 'dark'];
/** What each choice is called; the words are shown through t() where they are drawn, so that they follow the language. */
export const THEME_TEXT: Record<Theme, string> = { auto: N_('Follow device setting'), light: N_('Light'), dark: N_('Dark') };

export const currentTheme = (): Theme => {
  const v = saved('gtp.theme');
  return (THEMES as string[]).includes(v) ? (v as Theme) : 'auto';
};

/** "auto" leaves the choice to the device (the style sheet's media query); the other two pin it. */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'auto') root.removeAttribute('data-theme');
  else root.dataset.theme = theme;
  // The browser's own bar and the page behind an iPhone's notch take the colour of the page. The page has one colour for each
  // device setting (index.html): "auto" gives them back, a pinned theme puts its own ground in both, whatever the device says.
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const auto = (meta.dataset.auto ??= meta.content);
    meta.content = theme === 'auto' || !bg ? auto : bg;
  }
  document.dispatchEvent(new CustomEvent('gtp:theme', { detail: theme }));
}

export function setTheme(theme: Theme): void {
  save('gtp.theme', theme);
  applyTheme(theme);
}

// ------------------------------------------------------------------ pop-ups

/**
 * Close `panel` when the page is clicked anywhere else or Esc is pressed. `opener` is the button that opens it (a click on
 * it is not "elsewhere"). Returns a function that removes the listeners.
 */
export function dismissOnOutside(panel: HTMLElement, opener: HTMLElement, close: () => void): () => void {
  const onDown = (e: Event): void => {
    const t = e.target as Node;
    if (panel.contains(t) || opener.contains(t)) return;
    close();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey);
  return () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey);
  };
}
