// SPDX-License-Identifier: AGPL-3.0-only
//
// The part of STUN (RFC 5389) that an ICE-lite answerer needs (RFC 8445 section 2.5): read a browser's connectivity check,
// check it was made with the password this bridge gave out, and answer it. A lite agent never asks anything itself, so
// there is no client side here.
//
// A check is a Binding request whose USERNAME is "<our ufrag>:<their ufrag>" and whose MESSAGE-INTEGRITY is an HMAC-SHA1
// keyed with OUR password. That password was sent only to the page that logged in over the WebSocket, so a datagram from
// anybody else is not answered at all.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';

export const MAGIC = 0x2112a442;
const ATTR = { USERNAME: 0x0006, MESSAGE_INTEGRITY: 0x0008, XOR_MAPPED_ADDRESS: 0x0020, USE_CANDIDATE: 0x0025, FINGERPRINT: 0x8028 } as const;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;

/** A STUN message: the first two bits of a datagram are zero and the cookie is in place (RFC 7983 demultiplexing). */
export function isStun(b: Uint8Array): boolean {
  return b.length >= 20 && b[0]! < 4 && b[4] === 0x21 && b[5] === 0x12 && b[6] === 0xa4 && b[7] === 0x42;
}

export interface StunAttr {
  type: number;
  /** Where the attribute's header starts in the message. */
  offset: number;
  value: Buffer;
}

export interface StunMessage {
  type: number;
  transactionId: Buffer;
  attrs: StunAttr[];
  raw: Buffer;
}

export function parseStun(b: Uint8Array): StunMessage | null {
  if (!isStun(b)) return null;
  const raw = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const length = raw.readUInt16BE(2);
  if (length % 4 !== 0 || 20 + length !== raw.length) return null;
  const attrs: StunAttr[] = [];
  let at = 20;
  while (at + 4 <= raw.length) {
    const type = raw.readUInt16BE(at);
    const len = raw.readUInt16BE(at + 2);
    if (at + 4 + len > raw.length) return null;
    attrs.push({ type, offset: at, value: raw.subarray(at + 4, at + 4 + len) });
    at += 4 + ((len + 3) & ~3);
  }
  return { type: raw.readUInt16BE(0), transactionId: raw.subarray(8, 20), attrs, raw };
}

const integrity = (msg: Buffer, upTo: number, key: string): Buffer => {
  // The length in the header is the one the message would have if it ended right after MESSAGE-INTEGRITY.
  const head = Buffer.from(msg.subarray(0, upTo));
  head.writeUInt16BE(upTo - 20 + 24, 2);
  return createHmac('sha1', key).update(head).digest();
};

const fingerprintOf = (msg: Buffer, upTo: number): number => {
  const head = Buffer.from(msg.subarray(0, upTo));
  head.writeUInt16BE(upTo - 20 + 8, 2);
  return (crc32(head) ^ 0x5354554e) >>> 0;
};

/** Does the message carry a MESSAGE-INTEGRITY made with `key`, and (if present) a right FINGERPRINT? */
export function checkIntegrity(m: StunMessage, key: string): boolean {
  const mi = m.attrs.find((a) => a.type === ATTR.MESSAGE_INTEGRITY);
  if (!mi || mi.value.length !== 20) return false;
  const fp = m.attrs.find((a) => a.type === ATTR.FINGERPRINT);
  if (fp && (fp.value.length !== 4 || fp.value.readUInt32BE(0) !== fingerprintOf(m.raw, fp.offset))) return false;
  return timingSafeEqual(integrity(m.raw, mi.offset, key), mi.value);
}

export interface CheckRequest {
  transactionId: Buffer;
  /** The part of USERNAME before the colon: whom the check is for. */
  localUfrag: string;
  remoteUfrag: string;
  useCandidate: boolean;
}

/** A Binding request made with our password, or null for anything else (which is then not answered). */
export function readCheck(b: Uint8Array, localUfrag: string, localPwd: string): CheckRequest | null {
  const m = parseStun(b);
  if (!m || m.type !== BINDING_REQUEST) return null;
  const user = m.attrs.find((a) => a.type === ATTR.USERNAME)?.value.toString('utf8') ?? '';
  const colon = user.indexOf(':');
  if (colon < 0 || user.slice(0, colon) !== localUfrag) return null;
  if (!checkIntegrity(m, localPwd)) return null;
  return { transactionId: m.transactionId, localUfrag, remoteUfrag: user.slice(colon + 1), useCandidate: m.attrs.some((a) => a.type === ATTR.USE_CANDIDATE) };
}

const attr = (type: number, value: Buffer): Buffer => {
  const out = Buffer.alloc(4 + ((value.length + 3) & ~3));
  out.writeUInt16BE(type, 0);
  out.writeUInt16BE(value.length, 2);
  value.copy(out, 4);
  return out;
};

/** XOR-MAPPED-ADDRESS for an IPv4 or IPv6 address (RFC 5389 section 15.2). */
export function xorAddress(address: string, port: number, transactionId: Buffer): Buffer {
  const v6 = address.includes(':');
  const out = Buffer.alloc(v6 ? 20 : 8);
  out[1] = v6 ? 0x02 : 0x01;
  out.writeUInt16BE(port ^ (MAGIC >>> 16), 2);
  const key = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), transactionId]);
  const raw = v6 ? ipv6Bytes(address) : Buffer.from(address.split('.').map(Number));
  for (let i = 0; i < raw.length; i++) out[4 + i] = raw[i]! ^ key[i]!;
  return out;
}

function ipv6Bytes(address: string): Buffer {
  const plain = address.split('%')[0]!;
  const [head, tail = ''] = plain.split('::');
  const parts = (s: string): string[] => (s ? s.split(':') : []);
  const h = parts(head!);
  const t = parts(tail);
  const words = plain.includes('::') ? [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  words.forEach((w, i) => out.writeUInt16BE(parseInt(w, 16) || 0, i * 2));
  return out;
}

/** The answer to a check: Binding success with the address it came from, signed with our password. */
export function bindingSuccess(transactionId: Buffer, address: string, port: number, localPwd: string): Buffer {
  const header = Buffer.alloc(20);
  header.writeUInt16BE(BINDING_SUCCESS, 0);
  header.writeUInt32BE(MAGIC, 4);
  transactionId.copy(header, 8);
  let msg = Buffer.concat([header, attr(ATTR.XOR_MAPPED_ADDRESS, xorAddress(address, port, transactionId))]);
  msg = Buffer.concat([msg, attr(ATTR.MESSAGE_INTEGRITY, integrity(msg, msg.length, localPwd))]);
  const fp = Buffer.alloc(4);
  fp.writeUInt32BE(fingerprintOf(msg, msg.length), 0);
  msg = Buffer.concat([msg, attr(ATTR.FINGERPRINT, fp)]);
  msg.writeUInt16BE(msg.length - 20, 2);
  return msg;
}
