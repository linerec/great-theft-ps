// SPDX-License-Identifier: AGPL-3.0-only
//
// Helpers for HEVC (H.265) in Annex B form, as a console stream delivers it when asked for HEVC: the WebCodecs codec
// string, read from the stream's own parameter sets. Plain TypeScript, used by the page (web/video-player.ts).
//
// The string is the one ISO/IEC 14496-15 Annex E defines and the W3C "HEVC WebCodecs Registration" uses:
//   hev1.<profile space letter, none for 0><general_profile_idc>.<general_profile_compatibility_flags, bits reversed, in
//   hex>.<L or H for the tier><general_level_idc>.<the six constraint bytes in hex, separated by dots, trailing zero
//   bytes left out>
// for example "hev1.1.6.L120.90" (Main, level 4). "hev1" says the parameter sets may come in the stream itself, which
// is how an Annex B stream without a `description` brings them; some browsers know the same decoder only as "hvc1".

import { nalStarts } from './h264.ts';

/** HEVC NAL unit types this needs (the type is bits 1..6 of the first header byte). */
export const HEVC_NAL = { VPS: 32, SPS: 33, PPS: 34, IDR_W_RADL: 19, IDR_N_LP: 20, CRA: 21 } as const;

export const hevcNalType = (firstHeaderByte: number): number => (firstHeaderByte >> 1) & 0x3f;

/** The bytes of a NAL unit without its emulation prevention bytes (00 00 03 -> 00 00), at most `max` of them. */
function rbsp(data: Uint8Array, from: number, max: number): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (let i = from; i < data.length && out.length < max; i++) {
    const b = data[i]!;
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    // A start code ends the unit.
    if (zeros >= 2 && b <= 1) break;
    zeros = b === 0 ? zeros + 1 : 0;
    out.push(b);
  }
  return Uint8Array.from(out);
}

function reverseBits32(v: number): number {
  let r = 0;
  for (let i = 0; i < 32; i++) r = (r << 1) | ((v >>> i) & 1);
  return r >>> 0;
}

/** The codec string from the 12 bytes of a general profile_tier_level (profile byte, 4 compatibility, 6 constraint, level). */
function codecFromPtl(ptl: Uint8Array, prefix: string): string {
  const space = ptl[0]! >> 6;
  const tier = (ptl[0]! >> 5) & 1;
  const profile = ptl[0]! & 0x1f;
  const compat = ((ptl[1]! << 24) | (ptl[2]! << 16) | (ptl[3]! << 8) | ptl[4]!) >>> 0;
  const constraints = Array.from(ptl.subarray(5, 11));
  while (constraints.length && constraints.at(-1) === 0) constraints.pop();
  const level = ptl[11]!;
  return [
    prefix,
    `${space ? 'ABC'[space - 1] : ''}${profile}`,
    reverseBits32(compat).toString(16).toUpperCase(),
    `${tier ? 'H' : 'L'}${level}`,
    ...constraints.map((b) => b.toString(16).toUpperCase()),
  ].join('.');
}

/**
 * The WebCodecs codec string taken from the first SPS in the data (or, without one, the first VPS), or null if there is
 * neither. `prefix` is 'hev1' or 'hvc1'.
 */
export function findHevcCodec(data: Uint8Array, prefix: 'hev1' | 'hvc1' = 'hev1'): string | null {
  let fromVps: string | null = null;
  for (const s of nalStarts(data)) {
    const type = hevcNalType(data[s]!);
    if (type === HEVC_NAL.SPS) {
      // After the two byte NAL header: vps id (4 bits), max sub layers - 1 (3), temporal id nesting (1), then the
      // general profile_tier_level, 12 bytes.
      const b = rbsp(data, s + 2, 13);
      if (b.length === 13) return codecFromPtl(b.subarray(1), prefix);
    } else if (type === HEVC_NAL.VPS && fromVps === null) {
      // vps id (4), base layer flags (2), max layers - 1 (6), max sub layers - 1 (3), nesting (1), 0xffff (16): 4 bytes.
      const b = rbsp(data, s + 2, 16);
      if (b.length === 16) fromVps = codecFromPtl(b.subarray(4), prefix);
    }
  }
  return fromVps;
}

/** True if the access unit holds a picture a decoder can start from (IDR or CRA). */
export function hasHevcKey(data: Uint8Array): boolean {
  return nalStarts(data).some((s) => {
    const type = hevcNalType(data[s]!);
    return type >= HEVC_NAL.IDR_W_RADL && type <= HEVC_NAL.CRA;
  });
}
