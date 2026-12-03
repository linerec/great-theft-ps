// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { describe, it, type TestContext } from 'node:test';

import type { ConsoleLink, LinkHandlers } from '../src/bridge/console-link.ts';
import { CODEC, encodePing, MSG } from '../src/bridge/protocol.ts';
import { RtcPeer } from '../src/bridge/rtc/peer.ts';
import { startBridge } from '../src/bridge/server.ts';
import { WsConnection } from '../src/bridge/ws.ts';

// These sockets keep the session tests independent of the machine's network and of real time.
class Socket extends EventEmitter {
  writable = true;
  write(): boolean { return true; }
  end(): void { this.emit('close'); }
  destroy(): void { this.emit('close'); }
}

class Server extends EventEmitter {
  listen(_port: number, _host: string, ready: () => void): void { ready(); }
  address() { return { port: 8787 }; }
  closeAllConnections(): void {}
  close(done: () => void): void { done(); }
}

async function rig(test: TestContext) {
  let now = 0;
  let buffered = 0;
  let frameId = 0;
  let handlers!: LinkHandlers;
  let requests = 0;
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  test.mock.method(performance, 'now', () => now);
  test.mock.getter(WsConnection.prototype, 'bufferedBytes', () => buffered);
  const server = new Server();
  test.mock.method(http, 'createServer', () => server as unknown as http.Server);
  const link: ConsoleLink = {
    name: 'test',
    start: async (h) => { handlers = h; },
    requestKeyframe: () => { requests++; },
    sendPad: () => {}, setQuality: () => {}, stop: async () => {},
  };
  type Client = { conn: WsConnection; messages: Array<Record<string, unknown>>; binary: Uint8Array[] };
  const clients: Client[] = [];
  test.mock.method(WsConnection.prototype, 'sendText', function (this: WsConnection, text: string) {
    const client = clients.find((c) => c.conn === this) ?? clients.at(-1)!;
    client.conn = this;
    client.messages.push(JSON.parse(text));
  });
  test.mock.method(WsConnection.prototype, 'sendBinary', function (this: WsConnection, bytes: Uint8Array) {
    clients.find((c) => c.conn === this)!.binary.push(bytes);
  });
  const bridge = await startBridge({ host: '127.0.0.1', port: 0, root: '.', token: 'test-token', createLink: () => link });
  test.after(() => bridge.close());
  const open = async (resume?: unknown): Promise<Client> => {
    const client: Client = { conn: null as unknown as WsConnection, messages: [], binary: [] };
    clients.push(client);
    const socket = new Socket();
    server.emit('upgrade', { url: '/ws', headers: {
      host: '127.0.0.1:8787', connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    } }, socket, Buffer.alloc(0));
    const hello = Buffer.from(JSON.stringify({ type: 'hello', token: 'test-token', ...(resume ? { resume } : {}) }));
    assert.ok(hello.length < 126);
    socket.emit('data', Buffer.concat([Buffer.from([0x81, 0x80 | hello.length]), Buffer.alloc(4), hello]));
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(client.messages.some((m) => m.type === 'ready'));
    return client;
  };
  const client = await open();
  const channel = async () => {
    const peer = {
      answer: 'test-answer', bufferedBytes: 0, sent: [] as Uint8Array[], failAfter: Infinity,
      stats: { pending: 0, sent: 0, resent: 0, givenUp: 0, srttMs: 0, remote: '' },
      onMessage: (_bytes: Uint8Array) => {}, onClose: (_reason: string) => {},
      send(bytes: Uint8Array) {
        if (this.sent.length >= this.failAfter) return false;
        this.sent.push(bytes);
        return true;
      },
      close: () => {},
    };
    test.mock.method(RtcPeer, 'start', async () => peer as unknown as RtcPeer);
    client.conn.onMessage(JSON.stringify({ type: 'rtc-offer', sdp: 'test-offer' }));
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(client.messages.some((m) => m.type === 'rtc-answer'));
    peer.onMessage(encodePing(1));
    return peer;
  };
  return {
    client, open, channel,
    get requests() { return requests; },
    get handlers() { return handlers; },
    request: (c = client) => c.conn.onMessage(JSON.stringify({ type: 'keyframe' })),
    at: (ms: number) => { now = ms; },
    tick: (ms: number) => test.mock.timers.tick(ms),
    buffer: (bytes: number) => { buffered = bytes; },
    video: (key: boolean, size = 1) => handlers.onVideo({
      header: { codec: CODEC.H264, key, frameId: ++frameId, inputSeq: 0, ptsMs: now }, data: new Uint8Array(size),
    }),
  };
}

describe('the bridge media backlog', () => {
  it('limits page requests to one in flight until a key frame arrives or 1.2 seconds pass', async (test) => {
    const w = await rig(test);
    w.request();
    w.request();
    assert.equal(w.requests, 1);
    w.at(1199);
    w.request();
    assert.equal(w.requests, 1, 'the real console needs about 0.9 seconds to answer');
    w.at(1200);
    w.request();
    assert.equal(w.requests, 2, 'a missing key frame eventually allows a retry');
    w.video(true);
    w.request();
    assert.equal(w.requests, 3, 'arrival ends the previous request even before its timeout');
  });

  it('drops overloaded key frames and sound, stays in the streak and requests recovery only after draining', async (test) => {
    const w = await rig(test);
    w.video(true, 100_000);
    w.buffer(1_600_000);
    w.video(false);
    w.handlers.onAudio!(Uint8Array.of(1));
    w.request();
    assert.equal(w.requests, 0, 'a key frame requested into an overloaded queue would be wasted');
    w.video(true);
    w.video(false);
    assert.equal(w.client.binary.filter((b) => b[0] === MSG.VIDEO).length, 1, 'an overloaded key frame is not exempt');
    assert.equal(w.client.binary.some((b) => b[0] === MSG.AUDIO), false);
    w.buffer(0);
    w.at(1000);
    w.video(false);
    assert.equal(w.requests, 1, 'the first dependent frame after draining requests a new key frame');
    w.at(1100);
    w.video(false);
    w.request();
    assert.equal(w.requests, 1, 'dropped dependent frames and the page share the same request');
    w.video(true);
    w.video(false);
    w.handlers.onAudio!(Uint8Array.of(2));
    assert.equal(w.client.binary.filter((b) => b[0] === MSG.VIDEO).length, 3, 'a usable key frame ends the drop streak');
    assert.equal(w.client.binary.filter((b) => b[0] === MSG.AUDIO).length, 1);
    w.tick(1000);
    const stats = w.client.messages.find((m) => m.type === 'stats')!;
    assert.equal(stats.dropped, 5, 'key frames left out still count as dropped');
    assert.equal(stats.fps, 3);
  });

  it('lets a key frame larger than the limit wait whole: the frames behind it are sent and no other key frame is asked for', async (test) => {
    const w = await rig(test);
    // Two seconds of a stream that the line carries with nothing waiting: 600 000 bytes a second, so 300 000 may wait.
    w.video(true, 20_000);
    for (let t = 33; t < 2000; t += 33) {
      w.at(t);
      w.video(false, 20_000);
    }
    const before = w.client.binary.filter((b) => b[0] === MSG.VIDEO).length;
    w.at(2000);
    w.video(true, 600_000);
    // 16 ms later nearly all of it still waits: twice the limit.
    w.at(2016);
    w.buffer(580_000);
    w.video(false, 20_000);
    w.at(2032);
    w.buffer(580_000);
    w.video(false, 20_000);
    assert.equal(w.client.binary.filter((b) => b[0] === MSG.VIDEO).length, before + 3, 'nothing is left out behind a key frame that is still on its way');
    assert.equal(w.requests, 0, 'and no key frame is asked for because of a key frame');
    // The key frame is through; what waits now is frames that pile up, and that is the line not keeping up.
    w.at(2500);
    w.buffer(0);
    w.video(false, 20_000);
    w.at(2516);
    w.buffer(700_000);
    w.video(false, 20_000);
    assert.equal(w.client.binary.filter((b) => b[0] === MSG.VIDEO).length, before + 4, 'the allowance was the key frame\'s, not a new limit');
  });

  it('asks for the key frame at once when what waits will have left before it can come', async (test) => {
    const w = await rig(test);
    // 600 000 bytes a second for two seconds: 300 000 may wait.
    w.video(true, 20_000);
    for (let t = 33; t < 2000; t += 33) {
      w.at(t);
      w.video(false, 20_000);
    }
    const before = w.client.binary.length;
    w.at(2013);
    w.buffer(350_000);
    w.video(false, 20_000);
    assert.equal(w.client.binary.length, before, 'too much waits: the frame is left out');
    assert.equal(w.requests, 1, 'but it is gone in 0.6 s and a key frame takes 0.9 s: no reason to wait before asking');
    w.video(false, 20_000);
    assert.equal(w.requests, 1, 'once');
  });

  it('clears an in-flight request even when its key frame arrives while overloaded', async (test) => {
    const w = await rig(test);
    w.request();
    w.buffer(1_600_000);
    w.video(true);
    w.video(false);
    assert.equal(w.requests, 1);
    w.buffer(0);
    w.at(100);
    w.video(false);
    assert.equal(w.requests, 2, 'the unusable response still finished the old request');
  });

  for (const media of ['video', 'audio']) {
    it(`counts ${media} writes in the rate`, async (test) => {
      const w = await rig(test);
      for (let t = 0; t <= 3000; t += 100) {
        w.at(t);
        if (media === 'video') w.video(true, 400_000);
        else w.handlers.onAudio!(new Uint8Array(400_000));
      }
      const sent = w.client.binary.length;
      w.buffer(500_000);
      w.at(3100);
      w.video(true);
      assert.equal(w.client.binary.length, sent + 1, 'the measured fast rate allows this burst');
    });
  }

  it('starts measuring afresh when the socket is replaced', async (test) => {
    const w = await rig(test);
    // Three seconds of next to nothing: the smallest limit.
    for (let t = 0; t <= 3000; t += 100) {
      w.at(t);
      w.video(t === 0, 2_000);
    }
    const sent = w.client.binary.length;
    w.buffer(500_000);
    w.at(3100);
    w.video(true);
    assert.equal(w.client.binary.length, sent, 'far too much for what this socket has carried');
    const ready = w.client.messages.find((m) => m.type === 'ready')!;
    w.client.conn.close();
    const next = await w.open(ready.resume);
    w.video(true);
    assert.equal(next.binary.filter((b) => b[0] === MSG.VIDEO).length, 1, 'nothing is known about the new socket yet: it gets its first second');
  });

  it('counts accepted data channel pieces and gates recovery after a partial send', async (test) => {
    const w = await rig(test);
    const peer = await w.channel();
    for (let t = 0; t <= 3000; t += 100) {
      w.at(t);
      w.video(true, 200_000);
    }
    const sent = peer.sent.length;
    peer.bufferedBytes = 300_000;
    w.at(3100);
    w.video(true);
    assert.ok(peer.sent.length > sent, 'accepted pieces contribute to the measured delivery rate');
    const beforeDrop = peer.sent.length;
    peer.bufferedBytes = 1_600_000;
    w.video(true);
    assert.equal(peer.sent.length, beforeDrop, 'the channel queue has the same absolute ceiling');
    assert.equal(w.requests, 0, 'recovery waits for the channel queue to drain');
    peer.bufferedBytes = 0;
    peer.failAfter = peer.sent.length + 1;
    w.at(3200);
    w.video(true, 3000);
    assert.equal(peer.sent.length, beforeDrop + 1, 'only the first piece was accepted');
    assert.equal(w.requests, 1);
    w.video(false);
    w.request();
    assert.equal(w.requests, 1, 'a partial frame and the page cannot duplicate the recovery request');
  });

  it('shares the request gate with data channel closure and reattachment', async (test) => {
    const w = await rig(test);
    const peer = await w.channel();
    w.request();
    assert.equal(w.requests, 1);
    peer.onClose('lost');
    assert.equal(w.requests, 1, 'fallback cannot duplicate the page request');
    const ready = w.client.messages.find((m) => m.type === 'ready')!;
    w.client.conn.close();
    const next = await w.open(ready.resume);
    assert.equal(next.messages.find((m) => m.type === 'ready')!.resumed, true);
    assert.equal(w.requests, 1, 'attach uses the same request already in flight');
    w.video(true);
    w.request(next);
    assert.equal(w.requests, 2);
  });
});
