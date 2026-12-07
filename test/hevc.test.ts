// SPDX-License-Identifier: AGPL-3.0-only
//
// The WebCodecs codec string of an HEVC stream, read from its own parameter sets (src/bridge/hevc.ts).
//
// The fixtures are the VPS, SPS and PPS a real encoder wrote (x265 through ffmpeg 7, a 1280x720 test pattern: Main,
// 8 bit 4:2:0, level 4; and 1920x1080 at 10 bit, high tier, level 5.1), exactly as they came out, with their emulation
// prevention bytes. ffprobe names them "Main" level 120 and "Main 10" level 153. The browser's own HEVC encoder is
// tried against the same parser in `npm run e2e` where the browser has one (web/tester.ts codecChecks).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findHevcCodec, hasHevcKey, hevcNalType, HEVC_NAL } from '../src/bridge/hevc.ts';

const annexB = (...units: string[]): Uint8Array => Uint8Array.from(Buffer.concat(units.map((u) => Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from(u, 'hex')]))));

/** Emulation prevention, as an encoder does it: after two zero bytes, a 03 before any byte of 03 or less. */
const escape = (hex: string): string => {
  const out: number[] = [];
  let zeros = 0;
  for (const b of Buffer.from(hex, 'hex')) {
    if (zeros >= 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out).toString('hex');
};

const MAIN_VPS = '40010c01ffff016000000300900000030000030078959809';
const MAIN_SPS = '420101016000000300900000030000030078a00280802d165959a4932bc05a020000030002000003007810';
const MAIN_PPS = '4401c172b46240';
const MAIN10_VPS = '40010c01ffff222000000300900000030000030099959809';
const MAIN10_SPS = '420101222000000300900000030000030099a003c08010e4d96566924caf016808000003000800000301e040';
const MAIN10_PPS = '4401c172b46240';

describe('the HEVC codec string', () => {
  it('is read from the SPS of a real Main stream as the registration writes it', () => {
    assert.equal(findHevcCodec(annexB(MAIN_VPS, MAIN_SPS, MAIN_PPS)), 'hev1.1.6.L120.90');
    assert.equal(findHevcCodec(annexB(MAIN_VPS, MAIN_SPS, MAIN_PPS), 'hvc1'), 'hvc1.1.6.L120.90');
  });

  it('says Main 10 and the high tier for a real 10 bit stream', () => {
    assert.equal(findHevcCodec(annexB(MAIN10_VPS, MAIN10_SPS, MAIN10_PPS)), 'hev1.2.4.H153.90');
  });

  it('falls back to the VPS, which carries the same profile, and is null without either', () => {
    assert.equal(findHevcCodec(annexB(MAIN_VPS, MAIN_PPS)), 'hev1.1.6.L120.90');
    assert.equal(findHevcCodec(annexB(MAIN_PPS)), null);
    assert.equal(findHevcCodec(new Uint8Array(0)), null);
    assert.equal(findHevcCodec(annexB(MAIN_SPS.slice(0, 16))), null, 'a cut SPS');
  });

  it('takes the emulation prevention bytes out before reading (the compatibility flags of Main end in 00 00 03 00)', () => {
    // Without that step the fourth compatibility byte would be read as 03 and the flags would be wrong.
    assert.match(MAIN_SPS, /^42010101600000030090/);
    assert.equal(findHevcCodec(annexB(MAIN_SPS)), 'hev1.1.6.L120.90');
  });

  it('writes a profile space other than 0 as a letter and leaves out trailing zero constraint bytes', () => {
    // profile space 1, tier 0, profile 1; compatibility flags 0x40000000; constraints all zero; level 93.
    const sps = '4201' + escape('01' + '41' + '40000000' + '000000000000' + '5d');
    assert.equal(findHevcCodec(annexB(sps)), 'hev1.A1.2.L93');
  });

  it('knows a picture to start from', () => {
    assert.equal(hevcNalType(0x26), HEVC_NAL.IDR_W_RADL);
    assert.equal(hasHevcKey(annexB(MAIN_VPS, MAIN_SPS, MAIN_PPS, '2601af')), true);
    assert.equal(hasHevcKey(annexB('0201d0')), false, 'a trailing picture');
  });
});
