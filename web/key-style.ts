// SPDX-License-Identifier: AGPL-3.0-only
//
// The key layout as a choice of three, for the "Keyboard" tab beside the mouse feel: the layout made for GTA VI, the general
// one, or the person's own. A choice changes the keys and nothing else: the mouse feel, the measured response of the game and
// the name of the profile stay as they are, because a person who has tuned the mouse does not expect to lose that by trying
// another layout.
//
// "Own" is whatever is not one of the two ready-made layouts. It is remembered while a ready-made one is in use, so that
// going back to it is one click and trying the others costs nothing.

import { defaultProfile, gta6Profile, type Layer, type Profile } from '../src/engine/profile.ts';
import { N_ } from '../src/i18n/index.ts';

export type KeyStyle = 'gta6' | 'default' | 'custom';

/** The ready-made layouts. The names and hints are sentences for t(). */
export const KEY_STYLES: ReadonlyArray<{ id: Exclude<KeyStyle, 'custom'>; name: string; hint: string; layers: () => Layer[] }> = [
  {
    id: 'gta6',
    name: N_('GTA VI'),
    hint: N_('Laid out like the PC versions of GTA: F gets in and out of a car and switches to the driving keys (W accelerate, S brake, Space handbrake), E interacts, Q cover, Tab weapons, Left Shift run. Caps Lock switches between on foot and driving by hand. Taken from players\' guides, not tried in the game yet.'),
    layers: () => gta6Profile().layers,
  },
  {
    id: 'default',
    name: N_('Default'),
    hint: N_('A general layout for any game: every key presses one button for as long as it is held.'),
    layers: () => defaultProfile().layers,
  },
];

/** The same layers whatever order their keys were written in. */
function canon(layers: Layer[]): string {
  return JSON.stringify(layers.map((l) => ({ name: l.name, holdKey: l.holdKey, leftStickScale: l.leftStickScale, lookScale: l.lookScale, bindings: Object.entries(l.bindings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) })));
}

/** Which of the three the profile's keys are. */
export function styleOf(profile: Profile): KeyStyle {
  const now = canon(profile.layers);
  return KEY_STYLES.find((s) => canon(s.layers()) === now)?.id ?? 'custom';
}

/**
 * What choosing a style does. Returns the profile to use (a copy; only its keys differ) and the person's own layout to
 * remember: when they leave a layout of their own for a ready-made one, it is kept; choosing "own" brings it back, or, when
 * there is none yet, keeps the keys as they are, to be changed by hand.
 */
export function chooseStyle(profile: Profile, style: KeyStyle, custom: Layer[] | null): { profile: Profile; custom: Layer[] | null } {
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const kept = styleOf(profile) === 'custom' ? copy(profile.layers) : custom;
  const ready = KEY_STYLES.find((s) => s.id === style);
  const layers = ready ? ready.layers() : kept ? copy(kept) : copy(profile.layers);
  return { profile: { ...copy(profile), layers }, custom: kept };
}
