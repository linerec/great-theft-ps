// SPDX-License-Identifier: AGPL-3.0-only
//
// Whether the device the page is open on can run NeuralScreen (a Windows program by someone else that lays DLSS 5's
// neural rendering over a window: the guide under "Picture enhancement" in the settings). It runs on each player's own
// PC, not on the server, so the page looks at the PC it is open on: the system, and the graphics card as WebGL names it.
// What works on which card is what NeuralScreen's own README says (2026-12): made and checked on RTX 50, reported on
// RTX 40 (some RTX 4060s not), not known on RTX 30, not on RTX 20 and older.

import { N_ } from '../src/i18n/index.ts';

export type Fit = 'yes' | 'likely' | 'doubtful' | 'no' | 'unknown';

export interface PcCheck {
  fit: Fit;
  /** The card's name, shortened for people (or '' when the browser does not say). */
  gpu: string;
  /** What to tell the player (English; translated where it is shown, with {gpu}). */
  say: string;
}

/**
 * The card's name out of a WebGL renderer string: Chrome on Windows says, for example,
 * "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Laptop GPU (0x00002820) Direct3D11 vs_5_0 ps_5_0, D3D11)".
 */
export function gpuName(renderer: string): string {
  const r = renderer.trim();
  if (/^(WebKit WebGL|Mozilla|Generic Renderer)$/i.test(r)) return ''; // the browser's own name in the card's place: it does not say
  const angle = /^ANGLE \((.*)\)$/.exec(r);
  if (!angle) return r;
  // "vendor, card (id) backend, api": the card is the second part, without its id and the backend after it.
  const card = angle[1]!.split(', ')[1] ?? angle[1]!;
  return card.replace(/\s*\(0x[0-9a-fA-F]+\)/, '').replace(/\s+(Direct3D|D3D|vs_\d|OpenGL|Vulkan).*$/, '').trim();
}

/** The RTX generation (20, 30, 40, 50) of a card's name; null when it is not an RTX card or cannot be told. */
export function rtxGeneration(name: string): number | null {
  if (!/\bRTX\b/i.test(name)) return null;
  if (/\bBlackwell\b/i.test(name)) return 50;
  if (/\bAda\b/i.test(name)) return 40;
  const m = /\bRTX\s?([2-5])0([5-9])0\b/i.exec(name); // 2050 ... 5090; not the professional 4000 or 6000
  return m ? Number(m[1]) * 10 : null;
}

/** Whether the platform's name, as platformOfThisDevice gives it, is Windows ("Win32", "Windows"; "Darwin" is not). */
export const isWindows = (platform: string): boolean => /\bwin/i.test(platform);

export function neuralScreenCheck(platform: string, renderer: string): PcCheck {
  const gpu = gpuName(renderer);
  if (!isWindows(platform)) {
    return { fit: 'no', gpu, say: N_('This device is not a Windows PC, so NeuralScreen cannot run here. FSR 1 above works here; or open this page on a Windows PC with an NVIDIA RTX card.') };
  }
  if (!gpu) return { fit: 'unknown', gpu, say: N_('This PC runs Windows, but the browser does not say which graphics card it has. NeuralScreen needs an NVIDIA RTX 40 or 50 card.') };
  const gen = rtxGeneration(gpu);
  if (gen === 50) return { fit: 'yes', gpu, say: N_('This PC: {gpu} on Windows. It should work: NeuralScreen is made and checked on RTX 50.') };
  if (gen === 40) return { fit: 'likely', gpu, say: N_('This PC: {gpu} on Windows. Reported to work on RTX 40 (some RTX 4060s did not).') };
  if (gen === 30) return { fit: 'doubtful', gpu, say: N_('This PC: {gpu} on Windows. Not known to work on RTX 30, and its frame generation does not. Worth a try.') };
  if (gen === null && /nvidia|geforce|quadro/i.test(gpu) && /\bRTX\b/i.test(gpu)) return { fit: 'unknown', gpu, say: N_('This PC: {gpu} on Windows. Not a card NeuralScreen lists; RTX 40 and 50 are the ones known to work.') };
  // A laptop draws the page on the processor's own graphics and can have an RTX card besides, which the page never sees.
  if (/\bintel\b|\bradeon(\(tm\)|™)?\s+(\d+m\s+)?graphics\b/i.test(gpu)) return { fit: 'unknown', gpu, say: N_('The browser draws on {gpu} here. NeuralScreen needs an NVIDIA RTX 40 or 50 card: a laptop can have one besides.') };
  return { fit: 'no', gpu, say: N_('This PC: {gpu}. NeuralScreen needs an NVIDIA RTX 40 or 50 card. FSR 1 above works with any card.') };
}

/** The graphics card of this device as WebGL names it ('' when it cannot be told). Makes one small context and lets it go. */
export function rendererOfThisDevice(): string {
  try {
    const gl = document.createElement('canvas').getContext('webgl', { powerPreference: 'high-performance' });
    if (!gl) return '';
    // Chrome and Edge answer "WebKit WebGL" to RENDERER whatever the card is; its name is behind this extension. Firefox
    // gives the name to RENDERER itself.
    const more = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(gl.getParameter(more ? more.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  } catch {
    return '';
  }
}

/** The system the page runs on, as the browser says it. */
export function platformOfThisDevice(): string {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return nav.userAgentData?.platform || navigator.platform || navigator.userAgent;
}
