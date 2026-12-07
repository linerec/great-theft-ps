// SPDX-License-Identifier: AGPL-3.0-only
//
// A profile in a link: `#profile=<payload>` after the page's address, so that a layout and a mouse feel can be sent in a
// chat and opened with one tap instead of copying the profile text. This project's own.
//
// The payload is the profile's JSON, deflated (`d.`, CompressionStream "deflate-raw", which every current browser and
// Node have) or as it is (`j.`, where there is no CompressionStream), in base64url so that it survives being pasted. What
// comes out of a link is someone else's data: it is size-limited before and after inflating (a small link must not inflate
// into a huge one) and then goes through validateProfile like a downloaded file. The page asks before it uses it.
//
// The link carries nothing but the profile: never the page's token or anything else of the address it was made on.

import { MAX_PROFILE_BYTES, parseProfileText, type ParseResult, type Profile } from '../src/engine/profile.ts';

const PREFIX = '#profile=';
/** The longest payload taken from an address (a profile is far smaller; this only stops absurd input early). */
const MAX_PAYLOAD = 4 * MAX_PROFILE_BYTES;

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const canDeflate = (): boolean => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

/** Bytes through a compression stream, stopping (null) past `limit` bytes out or on data the stream refuses. */
async function through(bytes: Uint8Array, stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> }, limit: number): Promise<Uint8Array | null> {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The payload for a link. `compress: false` gives the plain form (what a browser without CompressionStream makes). */
export async function encodeProfileLink(profile: Profile, opts: { compress?: boolean } = {}): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(profile));
  if (opts.compress !== false && canDeflate()) {
    const packed = await through(json, new CompressionStream('deflate-raw'), Infinity);
    if (packed) return `d.${toBase64Url(packed)}`;
  }
  return `j.${toBase64Url(json)}`;
}

/** The profile in a payload, checked as any profile from outside is; or why it is not one. */
export async function decodeProfileLink(payload: string): Promise<ParseResult> {
  const bad = (why: string): ParseResult => ({ ok: false, errors: [`link: ${why}`] });
  if (payload.length > MAX_PAYLOAD) return bad('too long');
  const kind = payload.slice(0, 2);
  const bytes = fromBase64Url(payload.slice(2));
  if ((kind !== 'd.' && kind !== 'j.') || !bytes) return bad('not a profile link');
  let json: Uint8Array | null = bytes;
  if (kind === 'd.') {
    if (!canDeflate()) return bad('this browser cannot unpack it');
    json = await through(bytes, new DecompressionStream('deflate-raw'), MAX_PROFILE_BYTES);
    if (!json) return bad('damaged or too large');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(json);
  } catch {
    return bad('not text');
  }
  return parseProfileText(text);
}

/** The whole link for a profile on this page's address (the address without its own `#…`, which may hold a token). */
export async function profileLink(profile: Profile, base: { origin: string; pathname: string }, opts: { compress?: boolean } = {}): Promise<string> {
  return `${base.origin}${base.pathname}${PREFIX}${await encodeProfileLink(profile, opts)}`;
}

/** The payload in an address's `#…`, or null when it is not a profile link. */
export function profileFromHash(hash: string): string | null {
  return hash.startsWith(PREFIX) && hash.length > PREFIX.length ? hash.slice(PREFIX.length) : null;
}
