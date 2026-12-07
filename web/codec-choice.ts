// SPDX-License-Identifier: AGPL-3.0-only
//
// Whether the page asks the console for HEVC or H.264. This project's own. Plain functions with the browser handed in,
// tested in test/codec-choice.test.ts.
//
// HEVC (H.265) gives a sharper picture for the same data, but not every browser decodes it: Chrome and Edge do where the
// system has a decoder for it, Safari does, Firefox mostly does not. So the choice is offered only where
// VideoDecoder.isConfigSupported says yes for a stream like the console's (Main, 1080p, level 5.1), under the name the
// browser knows ("hev1", which the registration uses for a stream that brings its own parameter sets, or "hvc1"). A
// browser can say yes and then decode nothing (Safari has been reported to); the player notices (onCodecFailed), the
// page connects again with H.264, and this browser is remembered as one where HEVC does not work, until its user agent
// changes (an update may have fixed it).

export type HevcName = 'hev1' | 'hvc1';

/** What the console's 1080p60 HEVC stream is like: Main profile, main tier, level 5.1. */
const PROBE = { codecTail: '.1.6.L153.90', codedWidth: 1920, codedHeight: 1080 };

const browserCheck = async (config: { codec: string; codedWidth: number; codedHeight: number }): Promise<boolean> => {
  const Decoder = (globalThis as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
  if (!Decoder) return false;
  try {
    return (await Decoder.isConfigSupported(config)).supported === true;
  } catch {
    return false;
  }
};

/** The name under which this browser decodes HEVC, or null when it does not. */
export async function hevcName(isSupported: (config: { codec: string; codedWidth: number; codedHeight: number }) => Promise<boolean> = browserCheck): Promise<HevcName | null> {
  for (const name of ['hev1', 'hvc1'] as const) {
    if (await isSupported({ codec: `${name}${PROBE.codecTail}`, codedWidth: PROBE.codedWidth, codedHeight: PROBE.codedHeight }).catch(() => false)) return name;
  }
  return null;
}

/** Whether HEVC was found not to work in this browser: what was remembered is the user agent it failed in. */
export function hevcBrokenHere(remembered: string, userAgent: string): boolean {
  return remembered !== '' && remembered === userAgent;
}

/** The codec chosen: ?codec=hevc|h264 (for measuring a real console with the other one) before what was remembered. */
export function codecChoice(param: string | null, remembered: string): 'h264' | 'hevc' {
  if (param === 'hevc' || param === 'h264') return param;
  return remembered === 'hevc' ? 'hevc' : 'h264';
}

/** The codec to ask the console for. */
export function codecToAsk(choice: string, name: HevcName | null, broken: boolean): 'h264' | 'hevc' {
  return choice === 'hevc' && name !== null && !broken ? 'hevc' : 'h264';
}
