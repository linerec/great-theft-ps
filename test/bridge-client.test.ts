// SPDX-License-Identifier: AGPL-3.0-only
//
// The page's side of the bridge connection that speaks to a person: which language it tells the bridge it reads, and the words
// it gives for why a connection closed. The socket is a stand-in; nothing connects anywhere.

import assert from 'node:assert/strict';
import { afterEach, describe, it, type TestContext } from 'node:test';

import { encodeAudio, encodeSound, SOUND_REORDER_WAIT_MS as WAIT } from '../src/bridge/protocol.ts';
import { setLang } from '../src/i18n/index.ts';
import { BridgeClient } from '../web/bridge-client.ts';

class FakeSocket {
  static last: FakeSocket;
  static OPEN = 1;
  readyState = 0;
  binaryType = '';
  sent: string[] = [];
  onopen: () => void = () => {};
  onmessage: (e: { data: string | ArrayBuffer }) => void = () => {};
  onclose: (e: { code: number }) => void = () => {};
  onerror: () => void = () => {};
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
}
(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;

afterEach(() => setLang('en'));

describe('the page tells the bridge which language it reads', () => {
  it('in its first message, as it is when it connects', () => {
    const client = new BridgeClient();
    client.connect('ws://bridge/ws');
    FakeSocket.last.onopen();
    assert.equal(JSON.parse(FakeSocket.last.sent[0]!).lang, 'en');
    assert.equal(JSON.parse(FakeSocket.last.sent[0]!).type, 'hello');

    setLang('ko');
    client.connect('ws://bridge/ws', 'secret', 'aabbccddeeff');
    FakeSocket.last.onopen();
    const hello = JSON.parse(FakeSocket.last.sent[0]!);
    assert.equal(hello.lang, 'ko');
    assert.equal(hello.token, 'secret', 'the rest of the message is as it was');
    assert.equal(hello.console, 'aabbccddeeff');
  });
});

describe('why a connection closed, in the words of the page', () => {
  const closedWith = (code: number, serverSaid?: string): string => {
    const client = new BridgeClient();
    client.connect('ws://bridge/ws');
    if (serverSaid !== undefined) FakeSocket.last.onmessage({ data: JSON.stringify({ type: 'error', code: 'x', message: serverSaid }) });
    FakeSocket.last.onclose({ code });
    assert.equal(client.state, 'closed');
    return client.detail;
  };

  it('asks for a login, in English or in Korean', () => {
    assert.match(closedWith(4401), /^You need to log in\. Reloading the page opens the login window\./);
    setLang('ko');
    assert.match(closedWith(4401), /^로그인이 필요합니다\. 페이지를 새로 고치면 로그인 창이 열립니다\./);
  });

  it('says the time has ended unless the bridge said something itself, which is kept as it came', () => {
    assert.equal(closedWith(4403), 'Your time for today has ended');
    setLang('ko');
    assert.equal(closedWith(4403), '오늘 사용할 수 있는 시간이 끝났습니다');
    assert.equal(closedWith(4403, '오늘 사용할 수 있는 시간을 모두 썼습니다'), '오늘 사용할 수 있는 시간을 모두 썼습니다');
  });

  it('gives what the bridge said for any other close', () => {
    assert.equal(closedWith(1011, 'No PS5 is registered. Register a console first.'), 'No PS5 is registered. Register a console first.');
    assert.equal(closedWith(1006), 'closed (1006)');
  });
});

async function connectedChannel(test: TestContext) {
  let now = 0;
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  test.mock.method(performance, 'now', () => now);
  const channel = {
    readyState: 'open',
    binaryType: '',
    onopen: () => {},
    onmessage: (_e: { data: ArrayBuffer }) => {},
    onclose: () => {},
    send() {},
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: class {
    localDescription = { sdp: 'offer' };
    createDataChannel() { return channel; }
    async createOffer() { return { sdp: 'offer' }; }
    async setLocalDescription() {}
    close() {}
  } });
  const client = new BridgeClient();
  test.after(() => {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original);
    else delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  });
  client.connect('ws://bridge/ws');
  const socket = FakeSocket.last;
  socket.readyState = FakeSocket.OPEN;
  socket.onmessage({ data: JSON.stringify({ type: 'ready' }) });
  await Promise.resolve();
  await Promise.resolve();
  channel.onopen();
  const received: Array<number | null> = [];
  client.onAudio = (lost, payload) => received.push(lost ? null : payload[0]!);
  return {
    client, channel, socket, received,
    sound: (seq: number) => channel.onmessage({ data: encodeSound(seq, encodeAudio(Uint8Array.of(seq))).buffer as ArrayBuffer }),
    advance: (ms: number) => { now += ms; test.mock.timers.tick(ms); },
  };
}

describe('sound waiting in the browser connection', () => {
  it('expires a held frame at its deadline without waiting for the 50 ms picture timer', async (test) => {
    const w = await connectedChannel(test);
    w.sound(0);
    w.sound(2);
    assert.deepEqual(w.received, [0]);
    w.advance(WAIT - 1);
    assert.deepEqual(w.received, [0]);
    w.advance(1);
    assert.deepEqual(w.received, [0, null, 2]);
  });

  it('releases reordered frames immediately without a later loss', async (test) => {
    const w = await connectedChannel(test);
    w.sound(0);
    w.sound(2);
    assert.deepEqual(w.received, [0]);
    w.advance(WAIT / 2);
    w.sound(1);
    assert.deepEqual(w.received, [0, 1, 2]);
    w.advance(WAIT);
    assert.deepEqual(w.received, [0, 1, 2]);
  });

  it('discards held datagrams on fallback and still hands WebSocket audio over immediately', async (test) => {
    const w = await connectedChannel(test);
    w.sound(0);
    w.sound(2);
    assert.deepEqual(w.received, [0]);
    w.channel.onclose();
    assert.equal(w.client.transport, 'tcp');
    w.socket.onmessage({ data: encodeAudio(Uint8Array.of(3)).buffer as ArrayBuffer });
    assert.deepEqual(w.received, [0, 3]);
    w.advance(WAIT);
    assert.deepEqual(w.received, [0, 3], 'held UDP audio cannot play after the newer WebSocket audio');
  });
});
