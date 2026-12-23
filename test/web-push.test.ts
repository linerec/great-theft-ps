// SPDX-License-Identifier: AGPL-3.0-only
//
// Notifications (src/bridge/web-push.ts, src/bridge/push-store.ts, web/notify.ts): a message encrypted here is opened
// the way a browser opens it (RFC 8291), the VAPID token verifies with the server's key, only push services are sent to,
// and a member's request reaches the owner's devices with a link that opens the requests.

import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { encryptPayload, makeVapidKeys, parseSubscription, publicKeyOf, sendPush, vapidHeader, type PushSubscriptionJson } from '../src/bridge/web-push.ts';
import { PushStore } from '../src/bridge/push-store.ts';
import { AccountStore } from '../src/bridge/accounts.ts';
import { usePushStore } from '../src/bridge/auth-api.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { FakeLink } from './support/fake-link.ts';
import { keyBytes, pushSupport } from '../web/notify.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const bridges: Bridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-push-'));
  dirs.push(d);
  return d;
};

/** A browser's side: its key pair and auth secret, and how it opens a message (RFC 8291 section 3.4, RFC 8188). */
function browser(endpoint = 'https://web.push.apple.com/QGuQyavXut') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const sub: PushSubscriptionJson = { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const open = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    const rs = body.readUInt32BE(16);
    const idlen = body[20]!;
    const asPublic = body.subarray(21, 21 + idlen);
    const sealed = body.subarray(21 + idlen);
    assert.equal(rs, 4096);
    const shared = ecdh.computeSecret(asPublic);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
    assert.equal(plain[plain.length - 1], 0x02, 'the last record ends with the delimiter 2');
    return plain.subarray(0, plain.length - 1).toString('utf8');
  };
  return { sub, open };
}

describe('Web Push without a library', () => {
  it('encrypts a message that the browser opens, and differently each time', () => {
    const b = browser();
    const one = encryptPayload(b.sub, Buffer.from('{"title":"hi"}'));
    const two = encryptPayload(b.sub, Buffer.from('{"title":"hi"}'));
    assert.equal(b.open(one), '{"title":"hi"}');
    assert.notDeepEqual(one, two, 'a new salt and key each time');
    assert.throws(() => browser().open(one), 'another browser cannot open it');
  });

  it('signs a VAPID token for the push service that verifies with the server\'s public key', () => {
    const keys = makeVapidKeys();
    const h = vapidHeader(keys, 'https://web.push.apple.com/abc', 'https://gtp.example.synology.me', Date.UTC(2026, 11, 22));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    assert.ok(m);
    const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString());
    assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: Date.UTC(2026, 11, 22) / 1000 + 12 * 3600, sub: 'https://gtp.example.synology.me' });
    assert.equal(m[4], keys.publicKey);
    assert.equal(Buffer.from(keys.publicKey, 'base64url').length, 65);
    assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: publicKeyOf(keys), dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url')));
  });

  it('sends only to the push services, never to an address a page made up', () => {
    const { sub } = browser();
    assert.ok(parseSubscription(sub));
    assert.ok(parseSubscription({ ...sub, endpoint: 'https://fcm.googleapis.com/fcm/send/x' }));
    assert.ok(parseSubscription({ ...sub, endpoint: 'https://wns2-par02p.notify.windows.com/w/?token=x' }));
    for (const endpoint of ['http://web.push.apple.com/x', 'https://web.push.apple.com.evil.example/x', 'https://192.168.1.20/x', 'https://web.push.apple.com:8443/x', 'https://u:p@web.push.apple.com/x', 'not a url']) {
      assert.equal(parseSubscription({ ...sub, endpoint }), null, endpoint);
    }
    assert.equal(parseSubscription({ ...sub, keys: { ...sub.keys, auth: 'AAAA' } }), null);
    assert.equal(parseSubscription(null), null);
  });

  it('posts the encrypted message with the right headers, and says when a subscription is gone', async () => {
    const keys = makeVapidKeys();
    const b = browser();
    let seen: { url: string; headers: Record<string, string>; body: Uint8Array } | null = null;
    assert.equal(await sendPush(keys, b.sub, { title: 'T' }, 'https://gtp.example.synology.me', async (url, init) => ((seen = { url, ...init }), { status: 201 })), 'sent');
    assert.equal(seen!.url, b.sub.endpoint);
    assert.equal(seen!.headers['Content-Encoding'], 'aes128gcm');
    assert.match(seen!.headers.Authorization!, /^vapid t=/);
    assert.deepEqual(JSON.parse(b.open(Buffer.from(seen!.body))), { title: 'T' });
    assert.equal(await sendPush(keys, b.sub, {}, 's', async () => ({ status: 410 })), 'gone');
    assert.equal(await sendPush(keys, b.sub, {}, 's', async () => ({ status: 500 })), 'failed');
    assert.equal(await sendPush(keys, b.sub, {}, 's', async () => Promise.reject(new Error('offline'))), 'failed');
  });
});

describe('who gets notifications', () => {
  it('keeps the key and the devices in a file only this user reads, and drops a device the service says is gone', async () => {
    const dir = tmp();
    const gone = browser('https://web.push.apple.com/gone');
    const kept = browser('https://web.push.apple.com/kept');
    const s = new PushStore(dir, { fetcher: async (url) => ({ status: url.endsWith('/gone') ? 410 : 201 }) });
    assert.ok(s.add('owner', gone.sub, 'ko', 'https://gtp.example.synology.me'));
    assert.ok(s.add('owner', kept.sub, 'en', 'https://gtp.example.synology.me'));
    assert.equal(s.add('owner', { endpoint: 'https://192.168.1.20/x', keys: kept.sub.keys }, 'en', 's'), false);
    assert.equal(statSync(path.join(dir, 'push.json')).mode & 0o777, 0o600);
    assert.equal(await s.notify(['owner'], (lang) => ({ title: lang, body: '', url: '/' })), 1);
    const again = new PushStore(dir);
    assert.equal(again.publicKey, s.publicKey, 'the same key after a restart');
    assert.equal(again.count('owner'), 1, 'the gone device was dropped');
    again.remove('owner', kept.sub.endpoint);
    assert.equal(again.count('owner'), 0);
  });
});

describe('a request for more time on the owner\'s phone', () => {
  it('reaches the owner\'s devices in their language, with a link that opens the requests; a member gets told of more time', async () => {
    const dir = tmp();
    const accounts = new AccountStore({ dir: path.join(dir, 'accounts'), scryptCost: { n: 1024, r: 8, p: 1 } });
    await accounts.acceptInvite(accounts.invite('owner', { role: 'owner' }).code, 'owner-password');
    await accounts.acceptInvite(accounts.invite('kid', { dailyMinutes: 60 }).code, 'kid-password-1');
    const phone = browser('https://web.push.apple.com/owner-phone');
    const kidPhone = browser('https://web.push.apple.com/kid-phone');
    const got: Array<{ url: string; message: any }> = [];
    usePushStore(accounts, new PushStore(path.join(dir, 'accounts'), {
      fetcher: async (url, init) => {
        got.push({ url, message: JSON.parse((url.endsWith('owner-phone') ? phone : kidPhone).open(Buffer.from(init.body))) });
        return { status: 201 };
      },
    }));
    const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, accounts, store: new ConsoleStore(path.join(dir, 'c.json')), createLink: () => new FakeLink() });
    bridges.push(bridge);
    const base = `http://127.0.0.1:${bridge.port}`;
    const login = async (name: string, password: string): Promise<string> => /gtp_session=([^;]+)/.exec((await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) })).headers.get('set-cookie') ?? '')![1]!;
    const call = async (as: string, method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, { method, headers: { Cookie: `gtp_session=${as}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, data: await r.json() };
    };
    const owner = await login('owner', 'owner-password');
    const kid = await login('kid', 'kid-password-1');
    assert.equal((await fetch(`${base}/api/push/key`)).status, 401, 'only for someone logged in');
    const key = await call(owner, 'GET', '/api/push/key');
    assert.equal(Buffer.from(key.data.publicKey, 'base64url').length, 65);
    assert.equal((await call(owner, 'POST', '/api/push/subscribe', { subscription: phone.sub, lang: 'ko' })).status, 200);
    assert.equal((await call(kid, 'POST', '/api/push/subscribe', { subscription: kidPhone.sub, lang: 'en' })).status, 200);
    assert.equal((await call(kid, 'POST', '/api/push/subscribe', { subscription: { ...kidPhone.sub, endpoint: 'https://192.168.1.20/' } })).status, 400);

    assert.equal((await call(kid, 'POST', '/api/me/ask-time', { minutes: 30 })).status, 200);
    for (let i = 0; i < 100 && got.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(got.length, 1, 'only the owner is told of a request');
    assert.deepEqual(got[0]!.message, { title: '시간 요청', body: 'kid 님이 30분 더 달라고 합니다', url: '/#requests', tag: 'gtp-request-kid' });

    assert.equal((await call(owner, 'POST', '/api/users/extra', { name: 'kid', minutes: 30 })).status, 200);
    for (let i = 0; i < 100 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(got[1]!.url, kidPhone.sub.endpoint);
    assert.equal(got[1]!.message.body, '30 more min for today.');
  });

  it('serves the service worker so that it may look after the whole site', async () => {
    const dir = tmp();
    const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, store: new ConsoleStore(path.join(dir, 'c.json')), createLink: () => new FakeLink() });
    bridges.push(bridge);
    const r = await fetch(`http://127.0.0.1:${bridge.port}/web/sw.ts`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('service-worker-allowed'), '/');
    assert.match(await r.text(), /notificationclick/);
  });
});

describe('what the page says about notifications here', () => {
  const env = { hasServiceWorker: true, hasPushManager: true, hasNotification: true, permission: 'default', apple: true, standalone: true };
  it('works in the home screen app, asks for the home screen in Safari, and says when it is blocked', () => {
    assert.equal(pushSupport(env), 'ok');
    assert.equal(pushSupport({ ...env, hasPushManager: false, hasNotification: false, standalone: false }), 'needs-home-screen');
    assert.equal(pushSupport({ ...env, permission: 'denied' }), 'denied');
    assert.equal(pushSupport({ ...env, hasPushManager: false, apple: false }), 'unsupported');
  });
  it('turns the server key into bytes', () => {
    const keys = makeVapidKeys();
    assert.deepEqual(Buffer.from(keyBytes(keys.publicKey)), Buffer.from(keys.publicKey, 'base64url'));
  });
});
