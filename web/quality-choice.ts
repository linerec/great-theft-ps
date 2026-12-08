// SPDX-License-Identifier: AGPL-3.0-only
//
// Which picture quality the page asks for when it opens. This project's own.
//
// Why: the page always started at "Balanced" (960x540, 30 fps) and did not remember a choice, so every visit played a
// 540p picture that looks soft and blocky on a computer screen. chiaki-ng starts a PS5 at 1080p on the home network and
// at 720p from outside (gui/src/settings.cpp, resolution_default_ps5_local / _remote), and 1080p is the most a PS5 sends
// to Remote Play. So now: what was chosen before; else a computer gets "High quality" (1080p60), a phone "Low latency"
// (720p60), and a device that asks to save data or is on mobile data "Balanced". A line that cannot carry it still gets
// the offer of a lighter one (web/player-ui.ts, StepDownAdvisor).

import { QUALITY_PRESETS, type QualityPreset } from '../src/bridge/quality.ts';

export interface DeviceHints {
  /** A phone or tablet played by touch. */
  touch: boolean;
  /** navigator.connection.saveData. */
  saveData: boolean;
  /** navigator.connection.type === 'cellular'. */
  cellular: boolean;
}

const isPreset = (v: string | null | undefined): v is QualityPreset => !!v && Object.hasOwn(QUALITY_PRESETS, v);

/** ?quality= first (measurement runs), then the remembered choice, then what suits the device. */
export function startingQuality(param: string | null, remembered: string, device: DeviceHints): QualityPreset {
  if (isPreset(param)) return param;
  if (isPreset(remembered)) return remembered;
  if (device.saveData || device.cellular) return 'balanced';
  return device.touch ? 'low-latency' : 'quality';
}

/** What the browser says about the device's line (Chrome and Edge; others say nothing). */
export function connectionHints(): Pick<DeviceHints, 'saveData' | 'cellular'> {
  const c = (globalThis.navigator as { connection?: { saveData?: boolean; type?: string } } | undefined)?.connection;
  return { saveData: c?.saveData === true, cellular: c?.type === 'cellular' };
}
