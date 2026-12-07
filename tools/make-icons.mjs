// SPDX-License-Identifier: AGPL-3.0-only
//
// Draws the app icons (the PNGs a phone's "Add to Home Screen" and the web app manifest want) from web/icon.svg, with Chrome
// in headless mode: no image library is needed. The PNGs are square to the edge (the phone rounds them itself) and the picture
// sits well inside the middle, so that a round or squircle mask does not cut it. Run it again after changing icon.svg.
//   npm run icons

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find((p) => existsSync(p));
if (!chrome) {
  console.error('No Chrome found. Set CHROME to its path.');
  process.exit(2);
}

// The same drawing with square corners.
const svg = readFileSync(path.join(root, 'web', 'icon.svg'), 'utf8').replace(' rx="112"', '');
// For a maskable icon (Android cuts it to a circle, a squircle or a teardrop): the mark made smaller about the middle, so
// that it stays well inside the safe circle (80 % of the width) with room around it.
const maskable = svg.replace('<g id="mark"', '<g id="mark" transform="translate(256 256) scale(.8) translate(-256 -256)"');
if (maskable === svg) throw new Error('icon.svg has no <g id="mark">');
const dir = mkdtempSync(path.join(tmpdir(), 'gtp-icons-'));
try {
  for (const [file, size, drawing] of [['icon-192.png', 192, svg], ['icon-512.png', 512, svg], ['apple-touch-icon.png', 180, svg], ['icon-maskable-512.png', 512, maskable]]) {
    const page = path.join(dir, `${file}.html`);
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#2f6fe6}svg{display:block;width:${size}px;height:${size}px}</style>${drawing}`);
    const profile = path.join(dir, `profile-${file}`);
    const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`, `--window-size=${size},${size}`, `--screenshot=${path.join(root, 'web', file)}`, `file://${page}`], { stdio: 'ignore' });
    if (r.status !== 0) throw new Error(`Chrome failed for ${file}`);
    console.log(`web/${file}  ${size}x${size}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
