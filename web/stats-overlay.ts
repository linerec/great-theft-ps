// SPDX-License-Identifier: AGPL-3.0-only
//
// The numbers of the stream, in a few lines over the picture (F2, or "Stream numbers" under More). This project's own.
// The lines are made here, with no DOM, so that they are tested (test/stats-overlay.test.ts); player-ui.ts shows them
// twice a second, and tester.ts gathers what they say from the player, the connection and the bridge.

import { t } from '../src/i18n/index.ts';

export interface OverlaySnapshot {
  /** The picture's own size (0 before the first frame). */
  width: number;
  height: number;
  /** Frames put on the screen, and frames that came, in the last second. */
  fpsShown: number;
  fpsIn: number;
  kbps: number;
  /** The decoder's codec string ('' before the first key frame), and whether the graphics card decodes it (null: not known yet). */
  codec: string;
  hardware: boolean | null;
  /** The decoder's typical time per frame, and its slowest in the last second, ms. */
  decodeMs: number;
  decodeMaxMs: number;
  /** How long the pacing holds frames back, ms. */
  delayMs: number;
  /** Frames not shown (a newer one was due) and stills longer than 2.5 frames: in the last second, and since connecting. */
  skipped: number;
  hitches: number;
  skippedTotal: number;
  hitchesTotal: number;
  rttMs: number;
  transport: 'udp' | 'tcp';
  /** The data channel: pieces sent again and given up by the bridge, pictures the page could not put together. */
  resent: number;
  givenUp: number;
  partsLost: number;
  /** Frames the bridge left out in the last second (the page's line could not take them). */
  bridgeDropped: number;
  /** The console's leg since the stream began (a real console only). */
  console: { framesLost: number; fecRecovered: number; idrRequests: number; unitsLost: number; unitsReceived: number } | null;
}

const ms = (n: number): string => (n >= 10 ? n.toFixed(0) : n.toFixed(1));

/** A short name for a WebCodecs codec string: "H.264 High 4.2" / "HEVC Main" / the string itself. */
export function codecName(codec: string): string {
  const avc = /^avc1\.([0-9a-f]{2})[0-9a-f]{2}([0-9a-f]{2})$/i.exec(codec);
  if (avc) {
    const profile = ({ 0x42: 'Baseline', 0x4d: 'Main', 0x64: 'High' } as Record<number, string>)[parseInt(avc[1]!, 16)] ?? '';
    return `H.264${profile ? ` ${profile}` : ''} ${(parseInt(avc[2]!, 16) / 10).toFixed(1)}`;
  }
  const hevc = /^(?:hev1|hvc1)\.[A-C]?(\d+)\./i.exec(codec);
  if (hevc) return `HEVC${({ 1: ' Main', 2: ' Main 10' } as Record<string, string>)[hevc[1]!] ?? ''}`;
  return codec;
}

/** The overlay's lines, in the page's language. */
export function overlayLines(s: OverlaySnapshot): string[] {
  const out: string[] = [];
  out.push(s.width > 0 ? t('{width}×{height} · {fps} fps shown, {fpsIn} received', { width: s.width, height: s.height, fps: s.fpsShown, fpsIn: s.fpsIn }) : t('{fps} fps shown, {fpsIn} received', { fps: s.fpsShown, fpsIn: s.fpsIn }));
  if (s.codec) {
    const hw = s.hardware === null ? t('Checking') : s.hardware ? t('Yes') : t('No');
    out.push(t('{codec} · decoded by the graphics card: {hw}', { codec: codecName(s.codec), hw }));
  }
  out.push(t('Decode {ms} ms (slowest {max}) · pacing +{delay} ms', { ms: ms(s.decodeMs), max: ms(s.decodeMaxMs), delay: s.delayMs.toFixed(0) }));
  out.push(t('Skipped {skipped}, hitches {hitches} this second · {skippedTotal}, {hitchesTotal} in all', { skipped: s.skipped, hitches: s.hitches, skippedTotal: s.skippedTotal, hitchesTotal: s.hitchesTotal }));
  out.push(t('{kbps} kbps · round trip {rtt} ms · {way}', { kbps: s.kbps, rtt: s.rttMs > 0 ? s.rttMs.toFixed(0) : '-', way: s.transport === 'udp' ? 'UDP' : 'TCP' }));
  out.push(s.transport === 'udp'
    ? t('To this page: sent again {resent}, given up {givenUp}, pictures lost {lost}, left out {dropped}', { resent: s.resent, givenUp: s.givenUp, lost: s.partsLost, dropped: s.bridgeDropped })
    : t('To this page: left out {dropped}', { dropped: s.bridgeDropped }));
  if (s.console) {
    const c = s.console;
    const total = c.unitsReceived + c.unitsLost;
    out.push(t('From the PS5: packets lost {lost} ({share}%), frames lost {frames}, repaired {fec}, key frames asked {idr}', {
      lost: c.unitsLost, share: total > 0 ? ((100 * c.unitsLost) / total).toFixed(2) : '0', frames: c.framesLost, fec: c.fecRecovered, idr: c.idrRequests,
    }));
  }
  return out;
}

/**
 * Whether the graphics card decodes this codec here, by the browser's own word (isConfigSupported with
 * hardwareAcceleration 'prefer-hardware'), asked once per codec. `check` is the browser's VideoDecoder unless a test
 * gives another. Null when the browser cannot tell.
 */
export class HardwareDecode {
  #known = new Map<string, Promise<boolean | null>>();
  #check: (config: { codec: string; hardwareAcceleration: 'prefer-hardware' }) => Promise<boolean | null>;

  constructor(check?: (config: { codec: string; hardwareAcceleration: 'prefer-hardware' }) => Promise<boolean | null>) {
    this.#check = check ?? (async (config) => {
      const Decoder = (globalThis as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
      if (!Decoder) return null;
      try {
        return (await Decoder.isConfigSupported(config)).supported === true;
      } catch {
        return null;
      }
    });
  }

  ask(codec: string): Promise<boolean | null> {
    let known = this.#known.get(codec);
    if (!known) {
      known = this.#check({ codec, hardwareAcceleration: 'prefer-hardware' }).catch(() => null);
      this.#known.set(codec, known);
    }
    return known;
  }
}
