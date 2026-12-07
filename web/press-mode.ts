// SPDX-License-Identifier: AGPL-3.0-only
//
// "Hold or toggle" for the two actions people most often want the other way: aiming (L2) and sprinting (L3). A switch in
// the key settings, so that nobody has to find the binding and choose "Toggle on and off with each press" by hand.
//
// It only rewrites bindings: holding is `trigger:l2` / `btn:l3`, toggling is `latch:l2` / `latch:l3` on the same keys. The
// aim layer stays on while its latch is (src/engine/engine.ts), so its look scale holds while aiming by toggle too.

import { splitBindingKey, type Layer, type Profile } from '../src/engine/profile.ts';

export type PressAction = 'aim' | 'sprint';
export type PressMode = 'hold' | 'toggle';

const TEXT: Record<PressAction, Record<PressMode, string>> = {
  aim: { hold: 'trigger:l2', toggle: 'latch:l2' },
  sprint: { hold: 'btn:l3', toggle: 'latch:l3' },
};

/** The bindings that are this action, as [layer, binding key]: only plain presses whose whole text is the action. */
function places(profile: Profile, action: PressAction): Array<[Layer, string]> {
  const texts = Object.values(TEXT[action]);
  const plain = (layer: Layer): Array<[Layer, string]> =>
    Object.entries(layer.bindings)
      .filter(([key, text]) => splitBindingKey(key)?.activator === 'regular' && texts.includes(text))
      .map(([key]) => [layer, key]);
  if (action === 'aim') {
    // The aim layer's own key (right click) is where aiming is; without such a layer, the general layout's L2 keys.
    const layered: Array<[Layer, string]> = [];
    for (const layer of profile.layers.slice(1)) {
      const text = layer.holdKey ? layer.bindings[layer.holdKey] : undefined;
      if (layer.holdKey && text !== undefined && texts.includes(text)) layered.push([layer, layer.holdKey]);
    }
    if (layered.length) return layered;
  }
  // Sprint is in the general layout (a layer switched on by driving gives L3 other meanings, nitrous for one).
  return profile.layers[0] ? plain(profile.layers[0]) : [];
}

/** How the action is pressed in this profile now, or null when no key does it plainly (then there is no switch to show). */
export function pressModeOf(profile: Profile, action: PressAction): PressMode | null {
  const found = places(profile, action);
  if (!found.length) return null;
  const [layer, key] = found[0]!;
  return layer.bindings[key] === TEXT[action].toggle ? 'toggle' : 'hold';
}

/** A copy of the profile with every key of the action pressed this way. */
export function setPressMode(profile: Profile, action: PressAction, mode: PressMode): Profile {
  const next = JSON.parse(JSON.stringify(profile)) as Profile;
  for (const [layer, key] of places(next, action)) layer.bindings[key] = TEXT[action][mode];
  return next;
}
