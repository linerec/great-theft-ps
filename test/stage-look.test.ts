// SPDX-License-Identifier: AGPL-3.0-only
//
// How the page looks, where it can be checked without a browser: the colours and rules of web/app.css and web/index.html
// read as text. What a person sees was looked at in a real browser too (npm run preview, screenshots); this keeps it so.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FIRST_FRAME_WAIT_MS, OVERLAY_MIN_MS, overlayMayFade, sparkPlan } from '../web/stage-look.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(root, 'web', 'app.css'), 'utf8');
const html = readFileSync(path.join(root, 'web', 'index.html'), 'utf8');

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('the brand colour', () => {
  it('carries white words at 4.5:1 or more at both ends of its gradient, in every theme that sets it', () => {
    const brands = [...css.matchAll(/--brand:\s*linear-gradient\(([^;]+)\);/g)].map((m) => m[1]!);
    assert.ok(brands.length >= 1, 'the style sheet sets --brand');
    for (const b of brands) {
      const stops = b.match(/#[0-9a-f]{6}\b/gi) ?? [];
      assert.ok(stops.length >= 2, b);
      for (const stop of stops) assert.ok(contrast(stop, '#ffffff') >= 4.5, `${stop} with white: ${contrast(stop, '#ffffff').toFixed(2)}:1`);
    }
    assert.ok(contrast('#4a90ff', '#ffffff') < 4.5, 'the old start colour fails, so the check can fail');
  });
});

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
}

describe('what lies over the picture', () => {
  it('is dark whatever the page\'s theme: the box before the picture has its own tokens, as the bar over it has', () => {
    const overlay = rule('.overlay');
    for (const token of ['--ink', '--muted', '--surface2', '--line']) assert.match(overlay, new RegExp(`${token}:`), `.overlay sets ${token}`);
    assert.match(overlay, /color-scheme: dark/);
  });
});

describe('the colour of the browser\'s bar', () => {
  const metas = [...html.matchAll(/<meta name="theme-color" media="\(prefers-color-scheme: (\w+)\)" content="(#[0-9a-f]{6})">/g)].map((m) => [m[1], m[2]]);
  it('is the page\'s ground for each device setting', () => {
    const dark = css.match(/:root \{[^}]*--bg: (#[0-9a-f]{6})/)![1];
    const light = css.match(/:root\[data-theme="light"\] \{[^}]*--bg: (#[0-9a-f]{6})/)![1];
    assert.deepEqual(Object.fromEntries(metas), { light, dark });
  });

  it('follows a theme chosen by hand, and goes back to the device\'s when "auto" is chosen again', async () => {
    const tags = metas.map(([scheme, content]) => ({ media: scheme, content: content!, dataset: {} as Record<string, string> }));
    const root = { dataset: {} as Record<string, string>, removeAttribute: () => {} };
    const g = globalThis as unknown as Record<string, unknown>;
    let bg = '#f2f5f8';
    g.document = { documentElement: root, querySelectorAll: () => tags, dispatchEvent: () => true };
    g.getComputedStyle = () => ({ getPropertyValue: () => bg });
    try {
      const { applyTheme } = await import('../web/ui.ts');
      applyTheme('light');
      assert.deepEqual(tags.map((t) => t.content), ['#f2f5f8', '#f2f5f8'], 'pinned light: a dark device does not turn the bar dark');
      bg = '#0b1016';
      applyTheme('dark');
      assert.deepEqual(tags.map((t) => t.content), ['#0b1016', '#0b1016']);
      applyTheme('auto');
      assert.deepEqual(tags.map((t) => [t.media, t.content]), metas, 'each one has its own colour again');
    } finally {
      delete g.document;
      delete g.getComputedStyle;
    }
  });
});

/** The rules inside `@media (prefers-reduced-motion: reduce)` blocks, as one text. */
const reducedMotion = (): string => [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');

describe('the bar and panels over the picture', () => {
  it('hide the tip while a panel or the More menu is open (it lay across the panel)', () => {
    assert.match(css, /\.hud:has\(\.panel:not\(\[hidden\]\), \.hud-more:not\(\[hidden\]\)\) \.hud-tip \{ display: none; \}/);
  });

  it('let a panel rise into place when it opens, and not for someone who asks for less motion', () => {
    assert.match(css, /\.panel:not\(\[hidden\]\), \.hud-more:not\(\[hidden\]\) \{ animation: panel-in \.15s/);
    assert.match(css, /@keyframes panel-in \{ from \{ opacity: 0; transform: translateY\(6px\); \} \}/);
    assert.match(reducedMotion(), /\.panel, \.hud-more \{ animation: none !important; \}/);
  });
});

describe('a chart of the connection', () => {
  it('has only its base line until there are two numbers, so it reads as waiting rather than broken', () => {
    assert.deepEqual(sparkPlan([], 60, 60, 480, 80), { baseline: 74, points: [] });
    assert.deepEqual(sparkPlan([30], 60, 60, 480, 80).points, []);
  });

  it('puts the newest number at the right edge and the top value at the top of the box', () => {
    const p = sparkPlan([0, 60], 61, 60, 480, 80);
    assert.deepEqual(p.points, [[472, 74], [480, 6]]);
    assert.equal(sparkPlan([0, 120], 61, 60, 480, 80).points[1]![1], 6, 'more than the top: the box grows to it');
  });
});

describe('while it connects', () => {
  it('a light travels round the ring (a turning conic gradient), and stands still for someone who asks for less motion', () => {
    assert.match(css, /@property --a \{ syntax: '<angle>';/);
    assert.match(rule('.hero-icon .spinner'), /conic-gradient\(from var\(--a\)/);
    assert.match(rule('.hero-icon .spinner'), /animation: orbit/);
    assert.match(css, /@keyframes orbit \{ to \{ --a: 360deg; \} \}/);
    assert.doesNotMatch(css, /breathe/, 'the icon no longer swells');
    const reduced = reducedMotion();
    assert.match(reduced, /\.hero-icon \.spinner[,{ ]/);
    assert.match(reduced, /\.hero-icon \.spinner \{ background: [^}]*\}/, 'an even ring, without the light');
  });

  it('the box fades into the picture instead of vanishing', () => {
    assert.match(rule('.overlay[data-leaving="true"]'), /opacity: 0/);
    assert.match(css, /\n\.overlay \{ transition: opacity \.25s/);
    assert.match(css, /\.player:has\(#ps5Overlay:not\(\[hidden\]\):not\(\[data-leaving\]\)\) \.hud \{ visibility: hidden; \}/, 'the bar does not lie over the box while it waits for the first frame');
  });

  it('stays up at least a moment, then waits for the first frame (not for ever)', () => {
    const at = (now: number, framed: boolean): boolean => overlayMayFade({ shownAt: 1000, readyAt: 1100, now, framed });
    assert.equal(at(1100, true), false, 'ready 100 ms after it said "Connecting": it would flash');
    assert.equal(at(1000 + OVERLAY_MIN_MS, true), true);
    assert.equal(at(2000, false), false, 'ready, but no frame yet: the picture would be a black box');
    assert.equal(at(1100 + FIRST_FRAME_WAIT_MS, false), true, 'no frame for 3 s: the box goes anyway');
  });
});
