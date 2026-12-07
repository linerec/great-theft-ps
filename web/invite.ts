// SPDX-License-Identifier: AGPL-3.0-only
//
// Handing an invitation over, and what a new person is told once they have chosen a password.
//
// The owner sees the link three ways: as text with a Copy button, as a QR code that a phone opens with its camera (the owner
// is often at the computer and the new person has the phone), and with the phone's own Share sheet where the browser has
// one. After a person sets their password the page says once how to put it on the home screen, which is how a family
// finds it again; the copy on the home screen keeps its own login on an iPhone, so it may ask for the password once more.

import { t } from '../src/i18n/index.ts';
import { encodeQr, qrSvg } from './qr.ts';

/** The address an invitation code is opened at. */
export const inviteUrl = (origin: string, code: string): string => `${origin}/#invite=${code}`;

/** The device a person holds, roughly: what the steps to the home screen are called there. */
export type HomeDevice = 'ios' | 'android' | 'other';

export function homeDevice(userAgent: string, maxTouchPoints = 0): HomeDevice {
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios';
  // An iPad asks for the desktop site and says it is a Mac; only its touch screen gives it away.
  if (/Macintosh/.test(userAgent) && maxTouchPoints > 1) return 'ios';
  if (/Android/.test(userAgent)) return 'android';
  return 'other';
}

/** The steps to put the page on the home screen, in the words of the device. */
export function homeScreenSteps(device: HomeDevice): string {
  if (device === 'ios') return t('In Safari, tap Share (the square with the arrow), then Add to Home Screen.');
  if (device === 'android') return t('In Chrome, open the menu (⋮), then Add to Home screen or Install app.');
  return t('In your browser\'s menu, choose Install or Add to Home screen, or keep a bookmark.');
}

/** A key in this browser's storage: the hint is shown once, after the password is chosen, and never again. */
export const HOME_HINT_KEY = 'gtp.homeHint';

/** Should the hint be shown now? Only when it was asked for (a password was just chosen) and the page is not already on the home screen. */
export function wantHomeHint(stored: string | null, standalone: boolean): boolean {
  return stored === 'pending' && !standalone;
}

/** Fills `box` with the link of an invitation: the words, the link with Copy, Share where there is one, and the QR code. */
export function renderInvite(box: HTMLElement, name: string, url: string, button: (label: string, onClick: () => void) => HTMLButtonElement): void {
  box.replaceChildren();
  const p = document.createElement('p');
  p.textContent = t('Send this link to {name}. It works once, within 48 hours, and opening it lets them choose their own password.', { name });
  const input = document.createElement('input');
  input.type = 'text';
  input.readOnly = true;
  input.value = url;
  input.addEventListener('focus', () => input.select());
  const actions = document.createElement('div');
  actions.className = 'row wrap';
  const copy = button(t('Copy'), () => void navigator.clipboard?.writeText(url).then(() => (copy.textContent = t('Copied'))));
  actions.append(copy);
  if (typeof navigator.share === 'function') {
    actions.append(button(t('Share…'), () => void navigator.share({ title: t('Great Theft P.S invitation'), text: t('Open this to choose your password, {name}.', { name }), url }).catch(() => {})));
  }
  const figure = document.createElement('figure');
  figure.className = 'invite-qr';
  try {
    figure.append(qrSvg(encodeQr(url), 200));
    const caption = document.createElement('figcaption');
    caption.className = 'muted small';
    caption.textContent = t('Or scan this with the phone\'s camera.');
    figure.append(caption);
  } catch {
    figure.hidden = true; // longer than a QR code of version 10 holds: the link alone has to do
  }
  box.append(p, input, actions, figure);
}
