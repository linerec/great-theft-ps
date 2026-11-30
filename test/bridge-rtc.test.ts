// SPDX-License-Identifier: AGPL-3.0-only
//
// The bridge's side of the data channel: it answers a logged-in page's offer (and only then), it can be switched off,
// and a pad that arrives after a newer one (it came the other way round) is not applied. The channel itself against
// a real Chrome is in `npm run e2e`.

import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { emptyPadState } from '../src/engine/types.ts';
import { encodePad } from '../src/bridge/protocol.ts';
import { startBridge, type Bridge, type BridgeOptions } from '../src/bridge/server.ts';
import { FakeLink } from './support/fake-link.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token-rtc';
const bridges: Bridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
});

const OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:0123456789abcdefghijklmn',
  `a=fingerprint:sha-256 ${Array.from({ length: 32 }, () => 'AA').join(':')}`,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  '',
].join('\r\n');

async function session(extra: Partial<BridgeOptions> = {}): Promise<{ ws: WebSocket; next: (type: string) => Promise<Record<string, unknown>>; link: () => FakeLink }> {
  let link: FakeLink | null = null;
  const bridge = await startBridge({ host: '127.0.0.1', port: 0, token: TOKEN, root, createLink: () => (link = new FakeLink()), ...extra });
  bridges.push(bridge);
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`);
  const queue: Array<Record<string, unknown>> = [];
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') queue.push(JSON.parse(e.data) as Record<string, unknown>);
  };
  await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
  const next = async (type: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 200; i++) {
      const at = queue.findIndex((m) => m.type === type);
      if (at >= 0) return queue.splice(at, 1)[0]!;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no ${type}`);
  };
  return { ws, next, link: () => link! };
}

describe('the data channel, on the bridge', () => {
  it('answers a logged-in page with an ICE-lite answer for this computer', async () => {
    // Before the login an offer is the wrong first message: the connection is closed, nothing is answered.
    const early = await session();
    const closed = new Promise<number>((resolve) => (early.ws.onclose = (e) => resolve(e.code)));
    early.ws.send(JSON.stringify({ type: 'rtc-offer', sdp: OFFER }));
    assert.equal(await closed, 4401);
    const { ws, next } = await session();
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, client: 'test' }));
    await next('ready');
    ws.send(JSON.stringify({ type: 'rtc-offer', sdp: OFFER }));
    const answer = await next('rtc-answer');
    assert.equal(typeof answer.sdp, 'string');
    const sdp = String(answer.sdp);
    assert.match(sdp, /a=ice-lite/);
    assert.match(sdp, /a=setup:passive/);
    // The bridge answers on loopback only, so the socket and the one candidate are loopback too.
    assert.match(sdp, /a=candidate:1 1 udp \d+ 127\.0\.0\.1 \d+ typ host/);
    assert.doesNotMatch(sdp, /a=candidate:2 /);
    ws.close();
  });

  it('says no when it is switched off, and when the offer is not one', async () => {
    const off = await session({ rtc: { enabled: false } });
    off.ws.send(JSON.stringify({ type: 'hello', token: TOKEN, client: 'test' }));
    await off.next('ready');
    off.ws.send(JSON.stringify({ type: 'rtc-offer', sdp: OFFER }));
    assert.equal((await off.next('rtc-answer')).error, 'off');
    off.ws.close();
    const on = await session();
    on.ws.send(JSON.stringify({ type: 'hello', token: TOKEN, client: 'test' }));
    await on.next('ready');
    on.ws.send(JSON.stringify({ type: 'rtc-offer', sdp: 'v=0\r\n' }));
    assert.ok((await on.next('rtc-answer')).error);
    on.ws.close();
  });

  it('does not apply a pad older than one it already applied', async () => {
    const { ws, next, link } = await session();
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, client: 'test' }));
    await next('ready');
    const newer = emptyPadState();
    newer.r2 = 255;
    ws.send(encodePad(5, newer, false));
    ws.send(encodePad(4, emptyPadState(), false));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(link().lastPad.r2, 255);
    ws.close();
  });
});
