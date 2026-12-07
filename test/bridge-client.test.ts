// SPDX-License-Identifier: AGPL-3.0-only
//
// The page's side of the bridge connection that speaks to a person: which language it tells the bridge it reads, and the words
// it gives for why a connection closed. The socket is a stand-in; nothing connects anywhere.

import assert from 'node:assert/strict';
import { afterEach, describe, it, type TestContext } from 'node:test';

import { encodeAudio, encodeSound, SOUND_REORDER_WAIT_MS as WAIT } from '../src/bridge/protocol.ts';
import { setLang } from '../src/i18n/index.ts';
import { BUTTON, emptyPadState } from '../src/engine/types.ts';
import { CODEC, decodePad, encodeRumble, encodeVideo, MSG } from '../src/bridge/protocol.ts';
import { BridgeClient } from '../web/bridge-client.ts';

class FakeSocket {
  static last: FakeSocket;
  static sockets: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = '';
  sent: string[] = [];
  binary: Uint8Array[] = [];
  onopen: () => void = () => {};
  onmessage: (e: { data: string | ArrayBuffer }) => void = () => {};
  onclose: (e: { code: number }) => void = () => {};
  onerror: () => void = () => {};
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
    FakeSocket.sockets.push(this);
  }
  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(data);
    else this.binary.push(data);
  }
  close(): void { this.drop(1000); }
  open(): void {
    this.readyState = 1;
    this.onopen();
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose({ code });
  }
  message(value: unknown): void { this.onmessage({ data: JSON.stringify(value) }); }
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

describe('resuming after a lost page connection', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  const start = (): { client: BridgeClient; ws: FakeSocket } => {
    const client = new BridgeClient();
    client.connect('ws://bridge/ws', 'token', 'aabbccddeeff', { preset: 'saver' }, true);
    const ws = FakeSocket.last;
    ws.open();
    ws.message({ type: 'ready', link: 'mock', resume: secret });
    return { client, ws };
  };

  it('keeps the player callbacks, authenticates again, resumes, and offers a data channel again', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const oldPeer = globalThis.RTCPeerConnection;
    let offers = 0;
    const channels: Array<{ onmessage?: (e: { data: ArrayBuffer }) => void }> = [];
    class FakePeer {
      localDescription = { sdp: 'offer' };
      createDataChannel(): unknown {
        const channel = {};
        channels.push(channel);
        return channel;
      }
      async createOffer(): Promise<unknown> { offers++; return {}; }
      async setLocalDescription(): Promise<void> {}
      close(): void {}
    }
    (globalThis as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePeer;
    ctx.after(() => { globalThis.RTCPeerConnection = oldPeer; });
    const { client, ws } = start();
    ctx.after(() => client.disconnect());
    let frames = 0;
    client.onVideo = () => frames++;
    const video = client.onVideo;
    client.sendPad(emptyPadState(), false, 0);
    assert.equal(decodePad(ws.binary[0]!)!.seq, 1);
    const picture = encodeVideo({ codec: CODEC.PNG, key: true, frameId: 1, inputSeq: 0, ptsMs: 1 }, Uint8Array.of(1)).buffer as ArrayBuffer;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(offers, 1);
    ws.onerror();
    ws.drop();
    assert.equal(client.state, 'resuming', 'a socket error before close must not prevent resuming');
    assert.equal(client.detail, 'Reconnecting…');
    channels[0]!.onmessage?.({ data: picture });
    assert.equal(frames, 0, 'media from the abandoned data channel cannot reach the player');
    ctx.mock.timers.tick(149);
    assert.equal(FakeSocket.last, ws, 'not in the same instant: the browser reports an error and a close in a row');
    ctx.mock.timers.tick(1);
    const next = FakeSocket.last;
    assert.notEqual(next, ws, 'the first try comes at once: every moment of waiting is a moment without a picture');
    next.open();
    const hello = JSON.parse(next.sent[0]!);
    assert.equal(hello.type, 'hello');
    assert.equal(hello.resume, secret);
    assert.equal(hello.token, 'token');
    assert.equal(hello.console, 'aabbccddeeff');
    assert.deepEqual(hello.quality, { preset: 'saver' });
    assert.equal(hello.lock, true);
    next.message({ type: 'ready', link: 'mock', resume: secret, resumed: true });
    assert.equal(client.state, 'ready');
    assert.equal(client.onVideo, video, 'the existing player stays attached');
    client.sendPad(emptyPadState(), false, 1000);
    assert.equal(decodePad(next.binary[0]!)!.seq, 2, 'input sequences continue across the new socket');
    next.onmessage({ data: picture });
    assert.equal(frames, 1, 'the existing player receives the resumed picture');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(offers, 2);
    const count = FakeSocket.sockets.length;
    ctx.mock.timers.tick(7000);
    assert.equal(FakeSocket.sockets.length, count, 'ready cancels all resume attempts');
    assert.equal(client.state, 'ready');
  });

  it('tries at once, then about once a second, and gives up within the bridge grace period even if a socket never opens', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { client, ws } = start();
    ctx.after(() => client.disconnect());
    const before = FakeSocket.sockets.length;
    ws.drop();
    ctx.mock.timers.tick(150);
    assert.equal(FakeSocket.sockets.length, before + 1, 'the first try comes almost at once');
    ctx.mock.timers.tick(999);
    assert.equal(FakeSocket.sockets.length, before + 1);
    ctx.mock.timers.tick(1);
    assert.equal(FakeSocket.sockets.length, before + 2, 'and then about once a second');
    FakeSocket.last.drop();
    for (let i = 0; i < 7; i++) ctx.mock.timers.tick(1000);
    assert.equal(client.state, 'closed');
    const attempts = FakeSocket.sockets.length - before;
    assert.ok(attempts >= 3 && attempts <= 6, `${attempts} attempts`);
    ctx.mock.timers.tick(30_000);
    assert.equal(FakeSocket.sockets.length, before + attempts, 'no retry timer is left behind');
  });

  it('leaves a try alone once it has said hello: a slow answer is waited for, up to the deadline', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { client, ws } = start();
    ctx.after(() => client.disconnect());
    ws.drop();
    ctx.mock.timers.tick(150);
    const attempt = FakeSocket.last;
    const count = FakeSocket.sockets.length;
    attempt.open();
    for (let i = 0; i < 4; i++) ctx.mock.timers.tick(1000);
    assert.equal(FakeSocket.sockets.length, count, 'a line on which the answer takes seconds still gets it');
    assert.equal(client.state, 'resuming');
    attempt.message({ type: 'ready', link: 'mock', resume: secret, resumed: true });
    assert.equal(client.state, 'ready');
    // And one that never answers ends at the deadline all the same.
    FakeSocket.last.drop();
    ctx.mock.timers.tick(150);
    FakeSocket.last.open();
    ctx.mock.timers.tick(7000);
    assert.equal(client.state, 'closed');
  });

  it('sends bye on purpose and cancels a pending resume when disconnected', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const first = start();
    first.client.disconnect();
    assert.deepEqual(JSON.parse(first.ws.sent.at(-1)!), { type: 'bye' });
    assert.equal(first.ws.readyState, 3);
    const second = start();
    second.ws.drop();
    assert.equal(second.client.state, 'resuming');
    second.client.disconnect();
    assert.equal(second.client.state, 'closed');
    // No socket was open to say goodbye on: one goes to take the session back and end it, so that the bridge does not
    // keep the console for a page that gave up.
    const farewell = FakeSocket.last;
    farewell.open();
    assert.equal(JSON.parse(farewell.sent[0]!).resume, secret);
    farewell.message({ type: 'ready', link: 'mock', resume: secret, resumed: true });
    assert.deepEqual(JSON.parse(farewell.sent.at(-1)!), { type: 'bye' });
    assert.equal(farewell.readyState, 3);
    assert.equal(second.client.state, 'closed', 'the goodbye does not bring the page back');
    const count = FakeSocket.sockets.length;
    ctx.mock.timers.tick(10_000);
    assert.equal(FakeSocket.sockets.length, count, 'nothing tries again');
    assert.equal(second.client.state, 'closed');
  });

  it('does not retry a deliberate server end or a connection that was never ready', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    for (const code of [1001, 4401, 4403, 4409]) {
      const { client, ws } = start();
      ws.drop(code);
      assert.equal(client.state, 'closed', `close ${code}`);
      client.disconnect();
    }
    const ended = start();
    ended.ws.message({ type: 'error', code: 'link-closed', message: 'link ended' });
    ended.ws.drop(1000);
    assert.equal(ended.client.state, 'closed');
    const early = new BridgeClient();
    early.connect('ws://bridge/ws');
    FakeSocket.last.drop();
    assert.equal(early.state, 'closed');
    const count = FakeSocket.sockets.length;
    ctx.mock.timers.tick(10_000);
    assert.equal(FakeSocket.sockets.length, count);
  });

  it('ignores a superseded socket and falls back to closed when resume is refused', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { client, ws } = start();
    ctx.after(() => client.disconnect());
    ws.drop();
    ctx.mock.timers.tick(1000);
    const next = FakeSocket.last;
    next.open();
    ws.message({ type: 'ready', resume: secret });
    assert.equal(client.state, 'resuming', 'an old socket cannot change the new connection');
    next.message({ type: 'error', code: 'busy', message: 'another client is connected', holder: { name: 'Jiho', since: 1000, remainingSeconds: 90 } });
    next.drop(4409);
    assert.equal(client.state, 'closed');
    assert.deepEqual(client.holder, { name: 'Jiho', since: 1000, remainingSeconds: 90 }, 'who holds the console is kept for the page to say');
    const count = FakeSocket.sockets.length;
    ctx.mock.timers.tick(10_000);
    assert.equal(FakeSocket.sockets.length, count);
  });

  it('refuses to treat a fresh session as a resume and releases it with bye', (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { client, ws } = start();
    ws.drop();
    ctx.mock.timers.tick(1000);
    const next = FakeSocket.last;
    next.open();
    next.message({ type: 'ready', resume: 'a-fresh-secret' });
    assert.equal(client.state, 'closed');
    assert.deepEqual(JSON.parse(next.sent.at(-1)!), { type: 'bye' });
  });

  it('ignores old data channel negotiations that fail after resume', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const oldPeer = globalThis.RTCPeerConnection;
    ctx.after(() => { globalThis.RTCPeerConnection = oldPeer; });
    for (const pending of ['offer', 'answer']) {
      const peers: FakePeer[] = [];
      let fail = (): void => {};
      const wait = (): Promise<never> => new Promise((_resolve, reject) => (fail = () => reject(new Error('old negotiation failed'))));
      class FakePeer {
        closed = false;
        localDescription = { sdp: 'offer' };
        constructor() { peers.push(this); }
        createDataChannel(): unknown { return {}; }
        createOffer(): Promise<unknown> { return peers[0] === this && pending === 'offer' ? wait() : Promise.resolve({}); }
        async setLocalDescription(): Promise<void> {}
        setRemoteDescription(): Promise<void> { return wait(); }
        close(): void { this.closed = true; }
      }
      (globalThis as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePeer;
      const { client, ws } = start();
      ctx.after(() => client.disconnect());
      if (pending === 'answer') ws.message({ type: 'rtc-answer', sdp: 'old answer' });
      ws.drop();
      ctx.mock.timers.tick(1000);
      FakeSocket.last.open();
      FakeSocket.last.message({ type: 'ready', resume: secret, resumed: true });
      await Promise.resolve();
      await Promise.resolve();
      fail();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(peers.length, 2);
      assert.equal(peers[1]!.closed, false, `an abandoned ${pending} cannot close the resumed data channel`);
      client.disconnect();
    }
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
    bufferedAmount: 0,
    binaryType: '',
    sent: [] as Uint8Array[],
    onopen: () => {},
    onmessage: (_e: { data: ArrayBuffer }) => {},
    onclose: () => {},
    send(bytes: Uint8Array) { this.sent.push(bytes); },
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

describe('pads waiting for the page transport', () => {
  const connectedSocket = (test: TestContext) => {
    let now = 0;
    test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    test.mock.method(performance, 'now', () => now);
    const client = new BridgeClient();
    test.after(() => client.disconnect());
    client.connect('ws://bridge/ws');
    const socket = FakeSocket.last;
    socket.open();
    socket.message({ type: 'ready' });
    return {
      client, socket,
      send: (state = emptyPadState(), motion = false) => client.sendPad(state, motion, now),
      advance: (ms: number) => { now += ms; test.mock.timers.tick(ms); },
    };
  };
  const pads = (bytes: Uint8Array[]) => bytes.filter((b) => b[0] === MSG.PAD).map((b) => decodePad(b)!);

  it('keeps only the newest full state and flushes it from the 100 ms keep-alive', (test) => {
    const w = connectedSocket(test);
    w.send();
    w.send();
    assert.equal(pads(w.socket.binary).length, 1, 'unchanged input waits for the keep-alive');
    w.socket.bufferedAmount = 16 * 1024 + 1;
    const state = emptyPadState();
    for (let i = 1; i <= 100; i++) {
      state.leftX = i / 100;
      state.gyro.x = i;
      w.send(state, true);
    }
    w.advance(300);
    assert.equal(pads(w.socket.binary).length, 1, 'neither input nor the keep-alive adds to a stalled socket');
    state.leftX = 0;
    state.gyro.x = 0;
    w.socket.bufferedAmount = 0;
    w.advance(100);
    const sent = pads(w.socket.binary);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.seq, 2, 'skipped states do not consume sequence numbers');
    assert.equal(sent[1]!.state.leftX, 1, 'the pending state is copied before the engine mutates it');
    assert.equal(sent[1]!.state.gyro.x, 100, 'motion stays with the newest state');
    w.advance(100);
    assert.equal(pads(w.socket.binary).at(-1)!.seq, 3, 'the keep-alive continues after draining');
  });

  it('checks for drainage on the next input call without waiting for the keep-alive', (test) => {
    const w = connectedSocket(test);
    w.send();
    w.socket.bufferedAmount = 32 * 1024;
    const state = emptyPadState();
    state.rightX = 1;
    w.send(state);
    assert.equal(pads(w.socket.binary).length, 1);
    w.socket.bufferedAmount = 0;
    state.rightX = -1;
    w.send(state);
    assert.equal(pads(w.socket.binary).length, 2);
    assert.equal(pads(w.socket.binary)[1]!.state.rightX, -1);
  });

  it('sends a brief button and trigger press once before its release, even with no more input calls', (test) => {
    const w = connectedSocket(test);
    w.send();
    w.socket.bufferedAmount = 32 * 1024;
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    state.r2 = 255;
    w.send(state);
    state.buttons = 0;
    state.r2 = 0;
    state.leftX = -1;
    w.send(state);
    assert.equal(pads(w.socket.binary).length, 1);
    w.socket.bufferedAmount = 0;
    w.advance(100);
    let sent = pads(w.socket.binary);
    assert.equal(sent[1]!.state.buttons, BUTTON.cross);
    assert.equal(sent[1]!.state.r2, 255);
    assert.equal(sent[1]!.state.leftX, -1, 'a saved press does not replay old stick movement');
    w.advance(100);
    sent = pads(w.socket.binary);
    assert.equal(sent[2]!.state.buttons, 0);
    assert.equal(sent[2]!.state.r2, 0);
    assert.equal(sent[2]!.seq, sent[1]!.seq + 1);
  });

  it('holds a kept press for a moment before its release: 4 ms apart a game may not see it', (test) => {
    const w = connectedSocket(test);
    w.send();
    w.socket.bufferedAmount = 32 * 1024;
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    w.send(state);
    state.buttons = 0;
    w.send(state);
    w.socket.bufferedAmount = 0;
    // The input step goes on calling every 4 ms with the button up.
    w.advance(4);
    w.send(state);
    assert.equal(pads(w.socket.binary).at(-1)!.state.buttons, BUTTON.cross, 'the press goes out as soon as the line is free');
    const pressed = pads(w.socket.binary).length;
    for (let t = 4; t < 40; t += 4) {
      w.advance(4);
      w.send(state);
    }
    assert.equal(pads(w.socket.binary).length, pressed, 'and stays pressed for 40 ms');
    w.advance(4);
    w.send(state);
    assert.equal(pads(w.socket.binary).at(-1)!.state.buttons, 0, 'then the release follows');
    // A press that is still held is nothing kept: what follows it is not delayed.
    state.buttons = BUTTON.moon;
    w.advance(4);
    w.send(state);
    state.rightX = 1;
    w.advance(4);
    w.send(state);
    assert.equal(pads(w.socket.binary).at(-1)!.state.rightX, 1);
  });

  it('bounds the data channel too, preserves a tap and uses its own buffer instead of the socket buffer', async (test) => {
    const w = await connectedChannel(test);
    w.socket.bufferedAmount = 32 * 1024;
    w.client.sendPad(emptyPadState(), false, 0);
    w.channel.bufferedAmount = 1024;
    const state = emptyPadState();
    state.buttons = BUTTON.moon;
    w.client.sendPad(state, false, 1);
    state.buttons = 0;
    state.rightY = 1;
    w.client.sendPad(state, false, 2);
    w.advance(100);
    assert.equal(pads(w.channel.sent).length, 1);
    assert.equal(pads(w.socket.binary).length, 0, 'an overloaded channel does not spill stale pads onto TCP');
    w.channel.bufferedAmount = 0;
    w.advance(100);
    // Copies of a change (PAD_REPEAT_MS) carry its number: one of each number is what the bridge takes.
    const distinct = () => pads(w.channel.sent).filter((p, i, all) => all.findIndex((q) => q.seq === p.seq) === i);
    assert.equal(distinct()[1]!.state.buttons, BUTTON.moon);
    w.advance(100);
    assert.equal(distinct()[2]!.state.buttons, 0);
    assert.equal(distinct()[2]!.state.rightY, 1);
  });

  it('sends a change over the data channel twice more with the same number, unless a newer state went out', async (test) => {
    const w = await connectedChannel(test);
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    w.client.sendPad(state, false, 0);
    assert.equal(pads(w.channel.sent).length, 1);
    w.advance(8);
    w.advance(17);
    let sent = pads(w.channel.sent);
    assert.deepEqual(sent.map((p) => p.seq), [1, 1, 1], 'the press goes at 0, 8 and 25 ms under one number (the bridge drops copies by it)');
    assert.ok(sent.every((p) => p.state.buttons === BUTTON.cross));
    w.advance(100);
    sent = pads(w.channel.sent);
    assert.equal(sent.length, 4, 'the keep-alive is not repeated');
    assert.equal(sent[3]!.seq, 2);
    w.advance(1000);
    const before = pads(w.channel.sent).length;
    state.buttons = 0;
    w.client.sendPad(state, false, 0);
    w.advance(4);
    state.rightX = 1;
    w.client.sendPad(state, false, 0);
    w.advance(30);
    sent = pads(w.channel.sent).slice(before);
    assert.deepEqual(sent.map((p) => p.state.rightX), [0, 1, 1, 1], 'the release is superseded after 4 ms: only the newer state is sent again');
    assert.equal(new Set(sent.slice(1).map((p) => p.seq)).size, 1);
  });

  it('does not repeat pads on the WebSocket, which loses nothing', (test) => {
    const w = connectedSocket(test);
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    w.send(state);
    w.advance(30);
    assert.equal(pads(w.socket.binary).length, 1);
  });

  it('sends no copies over a channel that closed', async (test) => {
    const w = await connectedChannel(test);
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    w.client.sendPad(state, false, 0);
    w.channel.onclose();
    w.advance(30);
    assert.equal(pads(w.channel.sent).length, 1);
  });

  it('flushes pending input through the socket after channel closure and respects that buffer too', async (test) => {
    const w = await connectedChannel(test);
    w.channel.bufferedAmount = 1024;
    const state = emptyPadState();
    state.leftY = -1;
    w.client.sendPad(state, false, 0);
    w.channel.onclose();
    w.socket.bufferedAmount = 32 * 1024;
    w.advance(100);
    assert.equal(pads(w.socket.binary).length, 0);
    w.socket.bufferedAmount = 0;
    w.advance(100);
    assert.equal(pads(w.socket.binary)[0]!.state.leftY, -1);
    assert.equal(pads(w.socket.binary)[0]!.seq, 1);
  });

  it('discards pending presses when a connection ends, including before a resume', (test) => {
    const w = connectedSocket(test);
    w.socket.message({ type: 'ready', resume: 'secret' });
    w.socket.bufferedAmount = 32 * 1024;
    const state = emptyPadState();
    state.buttons = BUTTON.cross;
    w.send(state);
    assert.equal(pads(w.socket.binary).length, 0, 'the press is still waiting when the connection ends');
    w.socket.drop();
    w.advance(1000);
    const next = FakeSocket.last;
    next.open();
    next.message({ type: 'ready', resume: 'secret', resumed: true });
    w.advance(100);
    assert.equal(pads(next.binary).length, 0, 'a press from before the interruption cannot be replayed');
    w.send();
    assert.equal(pads(next.binary)[0]!.state.buttons, 0);
    w.client.disconnect();
    const sent = pads(next.binary).length;
    w.advance(1000);
    assert.equal(pads(next.binary).length, sent, 'disconnect stops the pad timer');
  });
});

describe('rumble from the bridge', () => {
  it('hands the two motor strengths to the page', () => {
    const client = new BridgeClient();
    const got: Array<[number, number]> = [];
    client.onRumble = (strong, weak) => got.push([strong, weak]);
    client.connect('ws://bridge/ws');
    const socket = FakeSocket.last;
    socket.open();
    socket.message({ type: 'ready' });
    socket.onmessage({ data: encodeRumble(255, 12).buffer as ArrayBuffer });
    socket.onmessage({ data: Uint8Array.of(MSG.RUMBLE, 1).buffer as ArrayBuffer });
    client.disconnect();
    assert.deepEqual(got, [[255, 12]]);
  });
});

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
