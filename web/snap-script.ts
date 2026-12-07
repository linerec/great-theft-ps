// SPDX-License-Identifier: AGPL-3.0-only
//
// Pieces of the measuring run against a real console (?snap=1, tools/snap-console.mjs). This project's own; tested in
// test/snap-script.test.ts.

/** One step of a ?keys= script. */
export type KeyStep =
  | { kind: 'tap'; code: string }
  | { kind: 'hold'; code: string; ms: number }
  | { kind: 'mouse'; button: 0 | 2 }
  | { kind: 'wait'; ms: number }
  | { kind: 'shot' };

/**
 * ?keys=a,b,...: a key code is tapped (KeyboardEvent.code), mouse0/mouse2 taps a mouse button, wait:<ms> waits,
 * hold:<code>:<ms> holds a key (500 ms when not said), shot saves a picture.
 */
export function parseKeyScript(text: string | null): KeyStep[] {
  return (text ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((step): KeyStep => {
    const [what, a, b] = step.split(':');
    if (what === 'wait') return { kind: 'wait', ms: Number(a) || 0 };
    if (what === 'shot') return { kind: 'shot' };
    if (what === 'hold') return { kind: 'hold', code: a ?? '', ms: Number(b) || 500 };
    if (what === 'mouse0' || what === 'mouse2') return { kind: 'mouse', button: what === 'mouse0' ? 0 : 2 };
    return { kind: 'tap', code: what! };
  });
}

/** The latest pictures that fit in `budget` characters together (at least the last one): a script's last pictures show where it got to. */
export function latestThatFit(frames: readonly string[], budget: number): string[] {
  const kept: string[] = [];
  for (let i = frames.length - 1, size = 0; i >= 0 && size + frames[i]!.length < budget; i--) {
    size += frames[i]!.length;
    kept.unshift(frames[i]!);
  }
  return kept.length ? kept : frames.slice(-1);
}
