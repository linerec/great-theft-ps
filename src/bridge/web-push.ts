// SPDX-License-Identifier: AGPL-3.0-only
//
// Notifications to a phone or computer that asked for them (Web Push), without any library. This project's own.
//
// Why: the owner wants a member's "Ask for more time" to show on the owner's iPhone, where the page is kept on the home
// screen, and tapping it to open the requests. iOS (16.4 and later) delivers Web Push to a web app on the home screen.
//
// How (the standards, done with node:crypto):
//  - The server has one key pair (P-256), made the first time and kept in push.json next to the accounts. Its public key
//    is what the page gives the browser when it subscribes (VAPID, RFC 8292).
//  - A subscription is an address at the browser maker's push service (Apple, Google, Mozilla, Microsoft) and two keys of
//    the browser's. A message is encrypted for those keys (RFC 8291, "aes128gcm" of RFC 8188) and POSTed to the address,
//    with a short token signed by the server's key that says which server sends it.
//  - Only addresses of the known push services are used: a subscription comes from a logged-in page, and the server must
//    not be made to send requests anywhere else.
//  - A service that says the subscription is gone (404, 410) gets it dropped.

import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from 'node:crypto';

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** The push services of Safari (iOS, macOS), Chrome and Android, Firefox and Edge. */
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

export const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
const fromB64url = (s: string): Buffer => Buffer.from(s, 'base64url');

/** A subscription as the page sent it, if it is one this server will send to. */
export function parseSubscription(v: unknown): PushSubscriptionJson | null {
  const s = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || typeof s.keys?.p256dh !== 'string' || typeof s.keys?.auth !== 'string') return null;
  let url: URL;
  try {
    url = new URL(s.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  const key = fromB64url(s.keys.p256dh);
  const auth = fromB64url(s.keys.auth);
  if (key.length !== 65 || key[0] !== 0x04 || auth.length !== 16) return null;
  return { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
}

export interface VapidKeys {
  /** The private key as JWK (kept in push.json). */
  privateJwk: { kty: string; crv: string; x: string; y: string; d: string };
  /** The public key, uncompressed point (65 bytes), base64url: what the page subscribes with. */
  publicKey: string;
}

export function makeVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as VapidKeys['privateJwk'];
  return { privateJwk: jwk, publicKey: b64url(Buffer.concat([Buffer.of(0x04), fromB64url(jwk.x), fromB64url(jwk.y)])) };
}

/** The Authorization header for one push service (RFC 8292): a JWT signed with ES256, valid for 12 hours. */
export function vapidHeader(keys: VapidKeys, endpoint: string, subject: string, nowMs = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const head = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64url(Buffer.from(JSON.stringify({ aud, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: subject })));
  const key: KeyObject = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64url(sig)}, k=${keys.publicKey}`;
}

/** The public key of a JWK private key, for checking signatures in tests. */
export const publicKeyOf = (keys: VapidKeys): KeyObject => createPublicKey(createPrivateKey({ key: keys.privateJwk, format: 'jwk' }));

/**
 * The body of a push message for one subscription (RFC 8291 with the aes128gcm coding of RFC 8188): a header with the
 * salt, the record size and the server's one-time public key, then the payload encrypted as a single record.
 * `salt` and `ephemeral` are for tests (known answers); normally new each time.
 */
export function encryptPayload(sub: PushSubscriptionJson, payload: Uint8Array, o: { salt?: Uint8Array; ephemeralPrivate?: Uint8Array } = {}): Buffer {
  const uaPublic = fromB64url(sub.keys.p256dh);
  const authSecret = fromB64url(sub.keys.auth);
  const ecdh = createECDH('prime256v1');
  if (o.ephemeralPrivate) ecdh.setPrivateKey(Buffer.from(o.ephemeralPrivate));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = Buffer.from(o.salt ?? randomBytes(16));
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // One record, the last: the payload and the delimiter 0x02.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.of(0x02)])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.of(asPublic.length), asPublic, sealed]);
}

export type PushResult = 'sent' | 'gone' | 'failed';
export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array }) => Promise<{ status: number }>;

/** Send one message. `subject`: who sends it, for the push service (the server's own https address). */
export async function sendPush(keys: VapidKeys, sub: PushSubscriptionJson, message: unknown, subject: string, fetcher: Fetcher = (u, i) => fetch(u, i)): Promise<PushResult> {
  const body = encryptPayload(sub, Buffer.from(JSON.stringify(message)));
  try {
    const res = await fetcher(sub.endpoint, {
      method: 'POST',
      headers: { TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: vapidHeader(keys, sub.endpoint, subject) },
      body,
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.status >= 200 && res.status < 300 ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}
