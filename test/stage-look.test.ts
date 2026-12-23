// SPDX-License-Identifier: AGPL-3.0-only
//
// How the page looks, where it can be checked without a browser: the colours and rules of web/app.css and web/index.html
// read as text. What a person sees was looked at in a real browser too (npm run preview, screenshots); this keeps it so.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FIRST_FRAME_WAIT_MS, hasPicture, OVERLAY_MIN_MS, overlayMayFade, SessionTally, sessionSummary, sparkPlan } from '../web/stage-look.ts';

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

describe('the colours of the page', () => {
  /** The tokens of a block of declarations: { ink: '#f4f5f6', … } (only plain colours). */
  const tokens = (from: string): Record<string, string> => {
    const at = css.indexOf(from);
    assert.ok(at >= 0, from);
    return Object.fromEntries([...css.slice(at, css.indexOf('}', at)).matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/g)].map((m) => [m[1]!, m[2]!]));
  };
  const themes = { dark: tokens('\n:root {'), light: tokens('\n:root[data-theme="light"] {'), 'light by the system': tokens(':root:not([data-theme="dark"]) {') };

  it('can be read: words, quiet words and the main button at 4.5:1 or more on every ground they stand on', () => {
    for (const [name, c] of Object.entries(themes)) {
      const pairs: Array<[string, string]> = [['ink', 'bg'], ['ink', 'surface'], ['ink', 'surface2'], ['ink', 'surface3'], ['muted', 'bg'], ['muted', 'surface'], ['muted', 'surface2'], ['cta-ink', 'cta'], ['accent', 'surface'], ['good', 'surface'], ['warn', 'surface'], ['bad', 'surface']];
      for (const [fg, bg] of pairs) {
        assert.ok(c[fg] && c[bg], `${name}: --${fg} and --${bg} are set`);
        assert.ok(contrast(c[fg], c[bg]) >= 4.5, `${name}: --${fg} on --${bg} is ${contrast(c[fg], c[bg]).toFixed(2)}:1`);
      }
    }
  });

  it('are the same light ones whether the system or the person chose light', () => {
    assert.deepEqual(themes['light by the system'], themes.light);
  });

  it('go on in the phone\'s own bars and in the app before it has loaded: the theme colours are the page\'s ground', () => {
    const meta = (scheme: string): string | undefined => new RegExp(`theme-color" media="\\(prefers-color-scheme: ${scheme}\\)" content="(#[0-9a-f]{6})"`).exec(html)?.[1];
    assert.equal(meta('dark'), themes.dark.bg);
    assert.equal(meta('light'), themes.light.bg);
    const manifest = JSON.parse(readFileSync(path.join(root, 'web', 'manifest.webmanifest'), 'utf8')) as { background_color: string; theme_color: string };
    assert.equal(manifest.background_color, themes.dark.bg);
    assert.equal(manifest.theme_color, themes.dark.bg);
  });
});

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
}

describe('an iPhone, where a page has no full screen of its own', () => {
  it('keeps every rule: `:fullscreen` stands only in rules that are for real full screen, never among others or in a :where()', () => {
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector] of bare.matchAll(/([^{}]*)\{/g)) {
      if (!/:fullscreen/.test(selector!)) continue;
      // A browser that does not know the word drops the whole rule (and inside :where() the part), so nothing else may hang on it.
      for (const part of selector!.split(',')) assert.match(part, /:fullscreen|:-webkit-full-screen/, `this rule is lost with it: ${selector!.trim()}`);
      assert.doesNotMatch(selector!, /:where\(|:not\(:fullscreen/, selector!.trim());
    }
    const player = readFileSync(path.join(root, 'web', 'player-ui.ts'), 'utf8');
    assert.match(player, /player\.dataset\.full = /, 'what the style sheet asks for instead is written by the page');
  });
});

describe('what lies over the picture', () => {
  it('is dark whatever the page\'s theme: the box before the picture has its own tokens, as the bar over it has', () => {
    const overlay = rule('.overlay');
    for (const token of ['--ink', '--muted', '--surface2', '--line']) assert.match(overlay, new RegExp(`${token}:`), `.overlay sets ${token}`);
    assert.match(overlay, /color-scheme: dark/);
  });
});

describe('the warning that time runs out', () => {
  it('is inside the player, so it is seen in full screen, and over the bar, but takes no click, touch or focus', () => {
    const player = html.slice(html.indexOf('id="ps5Stage"'), html.indexOf('</section>', html.indexOf('id="ps5Stage"')));
    const el = /<div id="timeBanner"[^>]*>/.exec(player)?.[0];
    assert.ok(el, 'the banner is an element of the player');
    assert.doesNotMatch(el, /tabindex/);
    const banner = rule('.time-banner');
    assert.match(banner, /pointer-events: none/);
    assert.match(banner, /top: calc\(var\(--kg-top, 0px\) \+/, 'below the key guide, which full screen puts at the top of the player');
    assert.ok(Number(/z-index: (\d+)/.exec(banner)?.[1]) > Number(/z-index: (\d+)/.exec(rule('.hud'))?.[1]), 'over the bar');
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

describe('the end of a session the person ended', () => {
  it('says how it went in one calm line', () => {
    assert.equal(sessionSummary({ seconds: 47 * 60 + 10, fpsAverage: 58.4, hitches: 2 }), '47 min played · 58 fps on average · 2 picture stalls');
    assert.equal(sessionSummary({ seconds: 42, fpsAverage: 60, hitches: 1 }), '42 s played · 60 fps on average · 1 picture stall');
    assert.equal(sessionSummary({ seconds: 2 * 3600 + 5 * 60, fpsAverage: null, hitches: 0 }), '2 h 5 min played · no picture stalls', 'no picture at all: no frame rate');
    assert.equal(sessionSummary({ seconds: 59.6 * 60, fpsAverage: 30, hitches: 0 }), '1 h 0 min played · 30 fps on average · no picture stalls');
  });

  it('counts from the moment it was ready, averages the seconds that had frames, and keeps the last count of stalls', () => {
    const tally = new SessionTally();
    tally.sample(60, 9); // before it started: not part of it
    tally.start(0);
    tally.sample(0, 0); // the first second, before a frame: it says nothing about smoothness
    tally.sample(60, 0);
    tally.sample(50, 1);
    tally.sample(55, 3);
    assert.deepEqual(tally.end(125_000), { seconds: 125, fpsAverage: 55, hitches: 3 });
    assert.deepEqual(tally.end(999_000), { seconds: 125, fpsAverage: 55, hitches: 3 }, 'asked again, the same session');
    tally.clear();
    assert.equal(tally.end(1_000_000), null, 'a new connection cancelled before it played has nothing to tell');
  });

  it('has no warning colour; a connection that broke off keeps its own', () => {
    assert.match(rule('.overlay[data-state="closed"] .hero-icon'), /color: #f3b0ab/);
    assert.doesNotMatch(css, /data-state="ended"\][^{]*\{[^}]*#f3b0ab/);
  });
});

describe('the last frame behind the box', () => {
  const frame = (n: number, paint: (i: number) => [number, number, number, number]): Uint8ClampedArray => {
    const data = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) data.set(paint(i), i * 4);
    return data;
  };
  it('is kept only when there was a picture: not a black canvas, not one that copied as nothing', () => {
    assert.equal(hasPicture(frame(320 * 180, () => [0, 0, 0, 255])), false, 'black');
    assert.equal(hasPicture(frame(320 * 180, () => [200, 200, 200, 0])), false, 'transparent: a canvas that would not be read');
    assert.equal(hasPicture(frame(320 * 180, () => [12, 14, 18, 255])), false, 'the dark ground with nothing on it');
    assert.equal(hasPicture(frame(320 * 180, (i) => (i % 20 === 0 ? [90, 140, 220, 255] : [10, 10, 10, 255]))), true, 'a dark scene with some light in it');
    assert.equal(hasPicture(new Uint8ClampedArray(0)), false);
  });

  it('lies blurred and darkened behind the box, and not while it connects', () => {
    assert.match(rule('.stage-backdrop::before'), /filter: blur\(24px\) brightness\(\.45\) saturate\(1\.2\)/);
    assert.match(rule('.stage-backdrop'), /z-index: -1/);
    assert.match(css, /\.overlay \{ isolation: isolate;/, 'the box is its own stacking context, so z-index -1 is above its ground and under its words');
    assert.match(rule('.overlay[data-state="connecting"] .stage-backdrop'), /display: none/);
  });
});

describe('type and corners', () => {
  it('come from one scale of tokens', () => {
    const root = rule(':root');
    for (const [token, value] of Object.entries({ '--fs-xs': '.75rem', '--fs-sm': '.8125rem', '--fs-md': '.9375rem', '--fs-lg': '1.125rem', '--fs-xl': '1.5rem', '--r-sm': '8px', '--r-md': '12px', '--r-lg': '16px', '--r-xl': '20px' })) {
      assert.match(root, new RegExp(`${token}: ${value.replace('.', '\\.')};`), token);
    }
  });

  it('make a heading in Settings a heading: the ink colour, semi-bold', () => {
    const h3 = rule('h3');
    assert.match(h3, /color: var\(--ink\)/);
    assert.match(h3, /font-weight: 600/);
  });

  it('never set the small labels of the route and the setup steps below .75rem', () => {
    for (const selector of ['.node .zone', '.node .sub', '.steps li', '.chip', '.stats dt', '.readout dt']) assert.match(rule(selector), /font-size: var\(--fs-xs\)/, selector);
    assert.match(rule('.link .lab'), /font: 600 var\(--fs-xs\)/);
  });
});

describe('tabs and choices', () => {
  it('look different: a tab is underlined, a chosen value is a pill', () => {
    const tab = rule('.ctabs [role="tab"]');
    assert.match(tab, /background: none/);
    assert.match(tab, /border-bottom: 2px solid transparent/);
    assert.match(tab, /border-radius: 0/);
    const chosen = rule('.ctabs [role="tab"][aria-selected="true"]');
    assert.match(chosen, /border-bottom-color: var\(--accent\)/);
    assert.doesNotMatch(chosen, /background|box-shadow/, 'no pill under the chosen tab');
    assert.match(rule('.ctabs'), /background: none/);
    assert.match(rule('.seg button[aria-pressed="true"]'), /background: var\(--surface\)/, 'the choices of a value stay pills');
  });
});

describe('the mark of the app', () => {
  const icon = readFileSync(path.join(root, 'web', 'icon.svg'), 'utf8');
  it('is one drawing, in the header and as the icon, in the brand colours', () => {
    assert.match(html, /<div class="brand"><img class="logo" src="\/web\/icon\.svg" alt=""/, 'the header shows icon.svg');
    assert.doesNotMatch(html, /class="logo"[^>]*>GTP</, 'not the letters in a pill any more');
    const brand = css.match(/--brand:\s*linear-gradient\(([^;]+)\);/)![1]!.match(/#[0-9a-f]{6}/gi);
    assert.deepEqual([...icon.matchAll(/stop-color="(#[0-9a-f]{6})"/gi)].map((m) => m[1]), brand);
  });

  it('keeps its mark inside the circle a maskable icon may be cut to, and the manifest has such an icon', () => {
    const r = Number(icon.match(/A(\d+) \d+ 0/)![1]);
    const stroke = Number(icon.match(/<g id="mark"[^>]*stroke-width="(\d+)"/)![1]);
    assert.ok(r + stroke / 2 <= 0.4 * 512, `the mark reaches ${r + stroke / 2} px from the middle; the safe circle is ${0.4 * 512}`);
    const manifest = JSON.parse(readFileSync(path.join(root, 'web', 'manifest.webmanifest'), 'utf8')) as { icons: Array<{ src: string; purpose: string }> };
    const maskable = manifest.icons.filter((i) => i.purpose.split(' ').includes('maskable'));
    assert.deepEqual(maskable.map((i) => i.src), ['/web/icon-maskable-512.png'], 'one icon of its own, not the "any" ones marked maskable too');
    assert.ok(readFileSync(path.join(root, 'web', 'icon-maskable-512.png')).length > 1000);
  });
});

describe('the home screen app on an iPhone', () => {
  it('keeps the top bar below the status bar, which it draws under (black-translucent, viewport-fit=cover)', () => {
    assert.match(html, /apple-mobile-web-app-status-bar-style" content="black-translucent"/);
    assert.match(html, /viewport-fit=cover/);
    const top = /\n\.top \{([^}]*)\}/.exec(css)?.[1] ?? '';
    assert.match(top, /padding: env\(safe-area-inset-top, 0px\)/, 'the bar starts below the status bar');
    assert.match(top, /height: var\(--top-h\)/);
    assert.match(css, /--top-h: calc\(56px \+ env\(safe-area-inset-top, 0px\)\)/, 'and is as much taller');
    assert.doesNotMatch(css, /100dvh - 56px/, 'what is sized by the bar counts the status bar too');
  });
});
