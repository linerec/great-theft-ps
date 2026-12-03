// SPDX-License-Identifier: AGPL-3.0-only
//
// Video packets as a console sends them, for tests that carry frames through the stream connection and the PS5 link:
// an H.264 stream header and frames that begin with a real slice header (the bytes of chiaki-ng's test/bitstream.c, as
// in test/videoreceiver.test.ts), cut into units and encrypted with the console's packet cipher. Only the slice header
// is real; the rest of a frame is filler, which nothing here decodes.

import type { TakionAvPacket } from '../../src/console/av-packet.ts';
import type { GKCrypt } from '../../src/console/gkcrypt.ts';
import { packetizeFrame } from '../frameprocessor.test-helpers.ts';

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s.replace(/\s+/g, ''), 'hex'));

/** SPS and PPS. */
export const H264_HEADER = hex('00 00 00 01 67 4d 40 32 91 8a 01 e0 08 9f 97 01 6a 02 02 02 80 00 03 e9 00 01 d4 c0 44 d0 f1 f1 50 00 00 00 01 68 ee 3c 80');
const SLICES = {
  /** A key frame. */
  I: hex('00 00 00 01 65 88 80 82 1f 00 49 ee 03 29 ff f8 7f 88 46 44 77 17 e7 6d b3 ad 38 19 74 5a f1 51'),
  /** Builds on the frame before it. */
  P: hex('00 00 00 01 41 9a 04 44 3f 41 5b f4 65 b4 3e 1a d3 a0 28 1f 83 63 0e c2 fc 9d 7a c7 c4 7d f9 18'),
  /** Builds on the frame six before it: what a console sends after it was told that the frames in between are missing. */
  R: hex('00 00 00 01 41 9b fd 98 89 df 00 03 24 60 47 1a 90 10 b3 2c 4e 45 fc ff 45 24 8c 79 ec 12 e5 9b'),
} as const;

export type FrameKind = keyof typeof SLICES;

/** One frame's packets, encrypted the way the stream connection decrypts them (key position plus one block). */
export function videoPackets(kind: FrameKind, frameIndex: number, consoleCipher: GKCrypt): TakionAvPacket[] {
  const frame = new Uint8Array(300).fill(0xa5);
  frame.set(SLICES[kind]);
  return packetizeFrame(frame, { frameIndex: frameIndex & 0xffff, unitSize: 100, fecUnits: 0 }).map((packet, i) => {
    const keyPos = BigInt(4096 + frameIndex * 4096 + i * 256);
    consoleCipher.encrypt(keyPos + 16n, packet.data);
    return { ...packet, keyPos };
  });
}
