// SPDX-License-Identifier: AGPL-3.0-only
//
// How the touch pad looks: how much of its buttons is seen over the game, and how large they are. Chosen in the pad's own
// menu (touch.ts) and kept in this browser. What is allowed is decided here, apart from the drawing, so it can be tested.

export type TouchSize = 'small' | 'medium' | 'large';
export interface TouchLook {
  /** The opacity of the buttons in percent. Never so low that they cannot be found again. */
  see: number;
  size: TouchSize;
}

export const TOUCH_LOOK_KEY = 'gtp.touch.look2';
export const SEE_MIN = 25;
export const DEFAULT_TOUCH_LOOK: TouchLook = { see: 75, size: 'medium' };
/** What a button's normal size is multiplied by (--k in app.css). The large one still fits every phone: `npm run e2e:phone`. */
export const SIZE_FACTOR: Record<TouchSize, number> = { small: 0.86, medium: 1, large: 1.12 };

/** What the browser kept (or nothing, or nonsense) as a look that can be used. */
export function readTouchLook(raw: string | null): TouchLook {
  let v: unknown;
  try {
    v = JSON.parse(raw ?? '');
  } catch {
    return { ...DEFAULT_TOUCH_LOOK };
  }
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const see = typeof o.see === 'number' && Number.isFinite(o.see) ? Math.min(100, Math.max(SEE_MIN, Math.round(o.see))) : DEFAULT_TOUCH_LOOK.see;
  const size = typeof o.size === 'string' && Object.hasOwn(SIZE_FACTOR, o.size) ? (o.size as TouchSize) : DEFAULT_TOUCH_LOOK.size;
  return { see, size };
}
