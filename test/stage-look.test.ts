// SPDX-License-Identifier: AGPL-3.0-only
//
// How the page looks, where it can be checked without a browser: the colours and rules of web/app.css and web/index.html
// read as text. What a person sees was looked at in a real browser too (npm run preview, screenshots); this keeps it so.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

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
