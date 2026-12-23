// SPDX-License-Identifier: AGPL-3.0-only
//
// What the game will start with, along the bottom of the cover (index.html #heroFacts): the quality, what it is played with,
// the way to the console, and a member's time left. Each can be pressed. Quality and controls are lists laid over their
// words, so a phone shows its own picker; they are the same choices as in the options (#qualityPreset, #touchToggle), which
// stay the ones the rest of the page reads. The connection is put in by ps5.ts, the time by account-ui.ts.

import { onLang, t } from '../src/i18n/index.ts';
import { QUALITY_PRESETS, type QualityPreset } from '../src/bridge/quality.ts';
import { prefersTouch } from './touch.ts';

/** "1080p · 60 fps" for a preset. */
export const pictureText = (preset: string): string => {
  const q = Object.hasOwn(QUALITY_PRESETS, preset) ? QUALITY_PRESETS[preset as QualityPreset] : null;
  return q ? t('{height}p · {fps} fps', { height: q.height, fps: q.fps }) : '';
};

/** What it is played with when it is not the touch pad: the controller that is there, else what this kind of device has. */
export const withoutTouch = (o: { pad: string | null; finger: boolean }): string => o.pad ?? (o.finger ? t('Controller') : t('Keyboard and mouse'));

/** What it is played with as things are: a connected controller comes first, since the drawn buttons go while it is there. */
export const playedWith = (o: { pad: string | null; touch: boolean; finger: boolean }): string => (o.touch && !o.pad ? t('Touch pad') : withoutTouch(o));

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Wires the two lists to the options they stand for. */
export function mountHomeFacts(): void {
  const preset = $<HTMLSelectElement>('qualityPreset');
  const quality = $<HTMLSelectElement>('heroQuality');
  const touch = $<HTMLInputElement>('touchToggle');
  const controls = $<HTMLSelectElement>('heroControls');
  let pad: string | null = null;

  const paint = (): void => {
    quality.replaceChildren(...[...preset.options].map((o) => new Option(`${o.textContent ?? ''} (${pictureText(o.value)})`, o.value)));
    quality.value = preset.value;
    const small = document.createElement('small');
    small.textContent = pictureText(preset.value);
    $('factQuality').replaceChildren(preset.selectedOptions[0]?.textContent ?? '', ' ', small);
    const other = withoutTouch({ pad, finger: prefersTouch() });
    controls.options[0]!.textContent = other;
    controls.options[1]!.textContent = t('Touch pad');
    controls.value = touch.checked ? 'touch' : 'pad';
    $('factControls').textContent = playedWith({ pad, touch: touch.checked, finger: prefersTouch() });
  };
  quality.addEventListener('change', () => {
    preset.value = quality.value;
    preset.dispatchEvent(new Event('change'));
  });
  controls.addEventListener('change', () => {
    touch.checked = controls.value === 'touch';
    touch.dispatchEvent(new Event('change'));
  });
  preset.addEventListener('change', paint);
  touch.addEventListener('change', paint);
  document.addEventListener('gtp:controller', (e) => {
    pad = (e as CustomEvent<{ name: string | null }>).detail.name;
    paint();
  });
  // The way to the console is explained in the card beside (on a phone: below) the cover.
  $<HTMLButtonElement>('factRoute').addEventListener('click', () => {
    const tab = document.querySelector<HTMLButtonElement>('[role="tab"][aria-controls="sideTabRoute"]');
    tab?.click();
    tab?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  onLang(paint);
  paint();
}
