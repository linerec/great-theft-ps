// SPDX-License-Identifier: AGPL-3.0-only
//
// The experiment of src/bridge/page-refs.ts as the bridge's session runs it: after a frame is left out on the way to the
// page, the console is told what is missing and the picture goes on with the first frame built on one the page has,
// instead of waiting for a key frame. Off by default. The console here is made up (frames that only say what they
// build on); what a real console does with the report is NOT known from this.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ConsoleLink, LinkHandlers } from '../src/bridge/console-link.ts';
import { PAGE_GAPS_KEPT, type PageGap, type PageRecoveryReport } from '../src/bridge/page-refs.ts';
import { CODEC, decodeVideo, encodePing, MSG } from '../src/bridge/protocol.ts';
import { StreamResearch } from '../src/bridge/ps5-link.ts';
import { RtcPeer } from '../src/bridge/rtc/peer.ts';
import { startBridge, type BridgeOptions } from '../src/bridge/server.ts';
import { WsConnection } from '../src/bridge/ws.ts';
import { FakeLink } from './support/fake-link.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// In-memory sockets and a clock the test moves, as in bridge-backlog.test.ts: nothing depends on the machine.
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

interface RigOptions {
  /** What the bridge is started with. Nothing: as anybody starts it. */
  bridge?: Pick<BridgeOptions, 'pageRecovery' | 'testDropFrameEveryMs'>;
  /** A link that cannot report missing frames (the native one, say). */
  cannotReport?: boolean;
}

async function rig(test: TestContext, o: RigOptions = {}) {
  let now = 0;
  let buffered = 0;
  let handlers!: LinkHandlers;
  let requests = 0;
  const reports: Array<[number, number]> = [];
  const state = { reportFails: false };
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
    ...(o.cannotReport ? {} : {
      reportMissing: (start: number, end: number): boolean => {
        if (state.reportFails) return false;
        reports.push([start, end]);
        return true;
      },
    }),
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
  const research = new StreamResearch();
  const log: string[] = [];
  const bridge = await startBridge({ host: '127.0.0.1', port: 0, root: '.', token: 'test-token', createLink: () => link, research, log: (line) => log.push(line), ...o.bridge });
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
  /** The frame indices the page was sent, in order. */
  const got = (c: Client = client): number[] => c.binary.filter((b) => b[0] === MSG.VIDEO).map((b) => decodeVideo(b)!.header.frameId);
  const frame = (index: number, ref: number | null, key: boolean, size = 1): void => handlers.onVideo({
    header: { codec: CODEC.H264, key, frameId: index, inputSeq: 0, ptsMs: now }, data: new Uint8Array(size), index, ref,
  });
  return {
    client, open, channel, got, reports, state, log,
    get requests() { return requests; },
    request: (c = client) => c.conn.onMessage(JSON.stringify({ type: 'keyframe' })),
    at: (ms: number) => { now = ms; },
    tick: (ms: number) => test.mock.timers.tick(ms),
    /** How much waits on the way to the page: 1.6 MB is over any limit. */
    buffer: (bytes: number) => { buffered = bytes; },
    key: (index: number, size?: number) => frame(index, null, true, size),
    /** A frame that builds on `ref` (the frame before it when not given). */
    p: (index: number, ref: number = (index - 1) & 0xffff, size?: number) => frame(index, ref, false, size),
    /** A frame that does not say what it builds on. */
    unknown: (index: number) => frame(index, null, false),
    /** What the bridge tells the page once a second, after the next second. */
    stats: (c: Client = client): Record<string, any> => {
      test.mock.timers.tick(1000);
      return c.messages.findLast((m) => m.type === 'stats')!;
    },
    recovery: (): PageRecoveryReport | undefined => (research.snapshot().leg as { recovery: PageRecoveryReport } | null)?.recovery,
  };
}

const TOO_MUCH = 1_600_000;
const ON = { bridge: { pageRecovery: 'corrupt-report' } } as const;

describe('page recovery: off unless asked for', () => {
  it('asks for a key frame and sends nothing until it comes, although the link could report and says what frames build on', async (test) => {
    const w = await rig(test);
    w.key(0);
    for (let i = 1; i < 10; i++) w.p(i);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(10);
    w.buffer(0);
    w.at(1016);
    w.p(11);
    w.at(1033);
    w.p(12, 9); // the page has frame 9, but this way does not look at it
    assert.deepEqual(w.got(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(w.requests, 1);
    assert.deepEqual(w.reports, [], 'nothing is reported to the console');
    w.at(1900);
    w.key(13);
    w.p(14);
    assert.deepEqual(w.got().slice(-2), [13, 14]);
    const stats = w.stats();
    assert.deepEqual(stats.recovery, { mode: 'keyframe', gaps: 1, frames: 3, reports: 0, onReference: 0, onKeyframe: 1, fellBack: 0, pageAsked: 0, pageAskedAfterReference: 0 });
    assert.equal(stats.dropped, 3);
    // The same measurements whichever way is in use, so that the two can be compared.
    assert.deepEqual(w.recovery()!.gaps, [{ t: 0, cause: 'backlog', frames: 3, ms: 900, reports: 0, resumedOn: 'keyframe', fellBack: false }]);
    assert.equal(w.recovery()!.mode, 'keyframe');
  });

  it('stays the usual way when the link cannot report, whatever was asked for', async (test) => {
    const w = await rig(test, { ...ON, cannotReport: true });
    w.key(0);
    w.p(1);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.buffer(0);
    w.p(3, 1);
    assert.deepEqual(w.got(), [0, 1], 'a frame built on one the page has is not sent: nobody told the console');
    assert.equal(w.requests, 1);
    w.key(4);
    assert.equal(w.stats().recovery.mode, 'keyframe');
    assert.equal(w.recovery()!.mode, 'keyframe', 'and the run says which way it really was');
    assert.ok(w.log.some((l) => /^client connected, link=test \(page recovery stays "keyframe": this link cannot report missing frames\)$/.test(l)), 'and so does the log');
  });

  it('leaves no frame out on purpose', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    for (let i = 1; i <= 200; i++) {
      w.at(i * 100);
      w.p(i);
    }
    assert.equal(w.got().length, 201);
    assert.equal(w.recovery(), undefined, 'nothing was left out, so there is nothing to tell');
    assert.ok(w.log.some((l) => l.startsWith('EXPERIMENT (page recovery: corrupt-report)')), 'the experiment is said to be on');
    assert.ok(!w.log.some((l) => l.includes('TEST HOOK')));
    assert.ok(w.log.includes('client connected, link=test'));
  });

  it('says nothing of an experiment when none is on', async (test) => {
    const w = await rig(test);
    assert.deepEqual(w.log, ['client connected, link=test']);
  });
});

describe('page recovery: the console is told what the page lacks', () => {
  it('reports the frame left out, leaves out and reports what was made on top of it, and goes on with the first frame built on one the page has', async (test) => {
    const w = await rig(test, ON);
    w.key(90);
    for (let i = 91; i < 100; i++) w.p(i);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(100);
    assert.deepEqual(w.reports, [[100, 100]], 'at once, with the frame');
    w.buffer(0);
    // The console had made these before the report reached it.
    w.at(1016);
    w.p(101);
    w.at(1033);
    w.p(102);
    assert.deepEqual(w.reports, [[100, 100], [100, 101], [100, 102]], 'one range that grows: the page got none of them');
    assert.equal(w.got().at(-1), 99);
    // And this one after: it builds on the last frame the page has.
    w.at(1050);
    w.p(103, 99);
    w.p(104);
    assert.deepEqual(w.got().slice(-3), [99, 103, 104]);
    assert.equal(w.requests, 0, 'no key frame was asked for');
    assert.equal(w.reports.length, 3, 'and nothing more is reported once the picture is back');

    const stats = w.stats();
    assert.deepEqual(stats.recovery, { mode: 'corrupt-report', gaps: 1, frames: 3, reports: 3, onReference: 1, onKeyframe: 0, fellBack: 0, pageAsked: 0, pageAskedAfterReference: 0 });
    assert.equal(stats.dropped, 3, 'frames left out are still counted as such');
    const recovery = w.recovery()!;
    assert.equal(recovery.mode, 'corrupt-report');
    assert.deepEqual(recovery.gaps, [{ t: 0, cause: 'backlog', frames: 3, ms: 50, reports: 3, resumedOn: 'reference', fellBack: false }]);
    assert.deepEqual(recovery.totals, { gaps: 1, frames: 3, reports: 3, onReference: 1, onKeyframe: 0, fellBack: 0, maxMs: 50, pageAsked: 0, pageAskedAfterReference: 0 });
  });

  it('does not send a later frame that builds on one of those left out', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.buffer(0);
    w.p(3, 1);
    assert.deepEqual(w.got(), [0, 1, 3]);
    // A console that had not understood: frame 4 builds on the frame the page never got.
    w.p(4, 2);
    assert.deepEqual(w.got(), [0, 1, 3], 'not decodable at the page, so it is not sent');
    assert.deepEqual(w.reports.at(-1), [4, 4], 'and the console is told about it');
    w.p(5, 3);
    assert.deepEqual(w.got(), [0, 1, 3, 5]);
    assert.deepEqual(w.recovery()!.gaps.map((g) => g.cause), ['backlog', 'reference']);
  });

  it('reports across the wrap from 65535 to 0 as the video receiver does', async (test) => {
    const w = await rig(test, ON);
    w.key(65530);
    for (let i = 65531; i < 65535; i++) w.p(i);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(65535);
    w.buffer(0);
    w.p(0, 65535);
    w.p(1, 0);
    assert.deepEqual(w.reports, [[65535, 65535], [65535, 0], [65535, 1]]);
    w.p(2, 65534);
    w.p(3, 2);
    assert.deepEqual(w.got().slice(-3), [65534, 2, 3]);
    assert.equal(w.requests, 0);
  });

  it('takes a key frame that comes meanwhile', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.buffer(0);
    w.at(1040);
    w.key(3);
    w.p(4);
    w.p(5, 1);
    assert.deepEqual(w.got(), [0, 1, 3, 4], 'and after it nothing older is built on');
    assert.deepEqual(w.recovery()!.gaps[0], { t: 0, cause: 'backlog', frames: 1, ms: 40, reports: 1, resumedOn: 'keyframe', fellBack: false });
  });

  it('goes on leaving out and reporting while too much waits, and sends nothing meanwhile', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.p(3, 1); // decodable, but the way to the page is still full
    w.p(4, 1);
    assert.deepEqual(w.got(), [0, 1]);
    assert.deepEqual(w.reports, [[2, 2], [2, 3], [2, 4]], 'the console must not build on a frame the page did not get');
    w.buffer(0);
    w.p(5, 1);
    assert.deepEqual(w.got(), [0, 1, 5]);
  });

  it('over the data channel a frame left out whole takes no message number, so the page sees no hole to wait for', async (test) => {
    const w = await rig(test, ON);
    const peer = await w.channel();
    const numbers = (): number[] => peer.sent.filter((b) => b[0] === MSG.PART).map((b) => new DataView(b.buffer, b.byteOffset).getUint32(1, true));
    w.key(0);
    w.p(1);
    w.at(1000);
    peer.bufferedBytes = TOO_MUCH;
    w.p(2);
    peer.bufferedBytes = 0;
    w.p(3);
    w.p(4, 1);
    assert.deepEqual(numbers(), [0, 1, 2], 'key, frame 1, frame 4');
    assert.deepEqual(w.reports, [[2, 2], [2, 3]]);
    assert.equal(w.requests, 0);
  });
});

describe('page recovery: a key frame after all', () => {
  it('asks for one when no frame the page can decode has come within half a second', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    for (let i = 1; i < 10; i++) w.p(i);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(10);
    w.buffer(0);
    // A console that goes on as if it had not been told.
    for (let i = 11; i <= 14; i++) {
      w.at(1000 + (i - 10) * 100);
      w.p(i);
    }
    assert.equal(w.requests, 0, 'not yet');
    assert.equal(w.reports.length, 5);
    w.at(1500);
    w.p(15);
    assert.equal(w.requests, 1, 'the usual way out');
    assert.equal(w.reports.length, 5, 'and no report any more: the key frame mends everything');
    w.at(1600);
    w.p(16);
    assert.equal(w.requests, 1, 'one request at a time, as ever');
    w.at(2400);
    w.key(17);
    w.p(18);
    assert.deepEqual(w.got().slice(-3), [9, 17, 18]);
    assert.deepEqual(w.recovery()!.gaps, [{ t: 0, cause: 'backlog', frames: 7, ms: 1400, reports: 5, resumedOn: 'keyframe', fellBack: true }]);
    assert.equal(w.stats().recovery.fellBack, 1);
  });

  it('asks for one at once when a frame does not say what it builds on', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.unknown(1);
    w.unknown(2);
    assert.deepEqual(w.got(), [0, 1, 2], 'while nothing is left out such frames are sent, as they always were');
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.unknown(3);
    w.buffer(0);
    w.unknown(4);
    assert.equal(w.requests, 1, 'as soon as a key frame would get through');
    assert.deepEqual(w.reports, [], 'a report would lead to a frame of which nobody could tell whether the page can decode it');
    assert.deepEqual(w.got(), [0, 1, 2]);
    w.key(5);
    assert.deepEqual(w.recovery()!.gaps[0]!.fellBack, true);
  });

  it('asks for one when the report could not be sent', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.state.reportFails = true;
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.buffer(0);
    w.p(3, 1);
    assert.equal(w.requests, 1);
    assert.deepEqual(w.got(), [0, 1], 'the console was not told, so nothing built on an older frame is expected or sent');
    w.key(4);
    assert.deepEqual(w.got(), [0, 1, 4]);
  });

  it('a page that asks for a key frame itself gets a real request, and is counted when that follows a picture that came back without one', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.request();
    assert.equal(w.requests, 1, 'its decoder failed: only a key frame helps it');
    w.at(2000);
    w.key(2);
    w.buffer(TOO_MUCH);
    w.at(3000);
    w.p(3);
    w.buffer(0);
    w.at(3050);
    w.p(4, 2);
    assert.deepEqual(w.got(), [0, 1, 2, 4]);
    assert.equal(w.requests, 1);
    // 300 ms after the picture came back on frame 4 the page says it cannot go on.
    w.at(3350);
    w.request();
    assert.equal(w.requests, 2);
    w.request();
    const stats = w.stats();
    assert.equal(stats.recovery.pageAsked, 3);
    assert.equal(stats.recovery.pageAskedAfterReference, 1, 'once for the one time the picture came back');
    assert.deepEqual([w.recovery()!.totals.pageAsked, w.recovery()!.totals.pageAskedAfterReference], [3, 1]);
  });

  it('a page that takes its session back starts from a key frame, not from what the page before it had', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    for (let i = 1; i < 5; i++) w.p(i);
    const ready = w.client.messages.find((m) => m.type === 'ready')!;
    w.client.conn.close();
    w.p(5);
    w.p(6);
    const next = await w.open(ready.resume);
    assert.equal(w.requests, 1, 'attaching asks for a key frame');
    w.at(100);
    w.p(7, 4); // the old page had frame 4; this one's decoder has nothing
    w.p(8);
    assert.deepEqual(w.got(next), []);
    assert.deepEqual(w.reports, [], 'and there is nothing a report could lead to');
    w.at(900);
    w.key(9);
    w.p(10);
    assert.deepEqual(w.got(next), [9, 10]);
    assert.deepEqual(w.recovery()!.gaps, [{ t: 0, cause: 'attach', frames: 2, ms: 800, reports: 0, resumedOn: 'keyframe', fellBack: false }], 'a key frame was the way from the start: nothing was given up');
  });

  it('a page that goes away in the middle of a gap ends it unmeasured: nobody saw the picture come back', async (test) => {
    const w = await rig(test, ON);
    w.key(0);
    w.p(1);
    w.at(1000);
    w.buffer(TOO_MUCH);
    w.p(2);
    w.buffer(0);
    const ready = w.client.messages.find((m) => m.type === 'ready')!;
    w.client.conn.close();
    w.at(4000);
    const next = await w.open(ready.resume);
    w.at(4100);
    w.p(3, 1);
    w.at(4500);
    w.key(4);
    assert.deepEqual(w.got(next), [4]);
    assert.deepEqual(w.recovery()!.gaps, [{ t: 0, cause: 'attach', frames: 1, ms: 400, reports: 0, resumedOn: 'keyframe', fellBack: false }], 'only what the page that came back waited for');
  });

  it('a frame that went out in part over the data channel is mended by a key frame: the page waits for one by itself', async (test) => {
    const w = await rig(test, ON);
    const peer = await w.channel();
    w.key(0);
    w.p(1);
    const before = peer.sent.length;
    peer.failAfter = before + 1;
    w.at(1000);
    w.p(2, 1, 3000);
    assert.equal(peer.sent.length, before + 1, 'only the first piece was taken');
    assert.equal(w.requests, 1);
    assert.deepEqual(w.reports, []);
    peer.failAfter = Infinity;
    w.p(3, 1);
    assert.equal(peer.sent.length, before + 1, 'a frame built on one the page has would sit behind the hole and then be thrown away');
    w.key(4);
    assert.ok(peer.sent.length > before + 1);
    assert.deepEqual(w.recovery()!.gaps.map((g) => [g.cause, g.resumedOn, g.fellBack]), [['piece', 'keyframe', false]]);
  });
});

describe('page recovery: frames left out on purpose (the test hook)', () => {
  it('leaves one frame out every so often: no key frame, and not while the picture is still coming back', async (test) => {
    const w = await rig(test, { bridge: { pageRecovery: 'corrupt-report', testDropFrameEveryMs: 100 } });
    assert.ok(w.log.includes('TEST HOOK: one frame is left out on purpose about every 100 ms'), 'never without saying so');
    w.key(0); // the time counts from here
    w.at(50);
    w.p(1);
    w.at(100);
    w.p(2); // left out on purpose
    w.at(200);
    w.p(3); // made before the console knew
    w.at(300);
    w.p(4, 1); // the time for the next one has come, but the picture is only now coming back
    w.at(350);
    w.key(5); // nor a key frame
    w.at(400);
    w.p(6); // the next
    w.at(450);
    w.p(7, 5);
    assert.deepEqual(w.got(), [0, 1, 4, 5, 7]);
    assert.deepEqual(w.reports, [[2, 2], [2, 3], [6, 6]]);
    assert.equal(w.requests, 0);
    assert.deepEqual(w.recovery()!.gaps, [
      { t: 0, cause: 'test', frames: 2, ms: 200, reports: 2, resumedOn: 'reference', fellBack: false },
      { t: 0, cause: 'test', frames: 1, ms: 50, reports: 1, resumedOn: 'reference', fellBack: false },
    ]);
  });

  it('measures the usual way with the same hook', async (test) => {
    const w = await rig(test, { bridge: { testDropFrameEveryMs: 1000 } });
    w.key(0);
    w.at(1000);
    w.p(1);
    assert.equal(w.requests, 1);
    w.at(1500);
    w.p(2);
    w.at(1900);
    w.key(3);
    assert.deepEqual(w.got(), [0, 3]);
    assert.deepEqual(w.recovery()!.gaps, [{ t: 0, cause: 'test', frames: 2, ms: 900, reports: 0, resumedOn: 'keyframe', fellBack: false }]);
  });
});

// ------------------------------------------------------------------ with real sockets and the test double

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A second and a half of the test double's stream with a frame left out on purpose every 200 ms, as a page gets it. */
async function watch(pageRecovery: 'keyframe' | 'corrupt-report'): Promise<{ mock: FakeLink; ids: number[]; keys: Set<number>; recovery: Record<string, number> }> {
  let mock!: FakeLink;
  const bridge = await startBridge({
    host: '127.0.0.1', port: 0, token: 'test-token', root, rtc: { enabled: false }, pageRecovery, testDropFrameEveryMs: 200,
    createLink: () => (mock = new FakeLink({ deltas: true })),
  });
  const ids: number[] = [];
  const keys = new Set<number>();
  let recovery: Record<string, number> = {};
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const m = JSON.parse(e.data) as { type: string; recovery?: Record<string, number> };
      if (m.type === 'stats' && m.recovery) recovery = m.recovery;
      return;
    }
    const v = decodeVideo(new Uint8Array(e.data as ArrayBuffer));
    if (!v) return;
    ids.push(v.header.frameId);
    if (v.header.key) keys.add(v.header.frameId);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('websocket error'));
    });
    ws.send(JSON.stringify({ type: 'hello', token: 'test-token', client: 'test', quality: { preset: 'saver', width: 320, height: 180, fps: 30 } }));
    for (let i = 0; i < 100 && recovery.gaps === undefined; i++) await sleep(50);
    for (let i = 0; i < 60 && !(recovery.gaps! >= 3); i++) await sleep(50);
  } finally {
    ws.close();
    await bridge.close();
  }
  return { mock, ids, keys, recovery };
}

describe('page recovery: the test double', () => {
  const frames = async (link: FakeLink, count: number): Promise<Array<[number, number | null | undefined, boolean, number | undefined]>> => {
    const seen: Array<[number, number | null | undefined, boolean, number | undefined]> = [];
    await link.start({ onVideo: (f) => seen.push([f.header.frameId, f.ref, f.header.key, f.index]), onStatus: () => {} }, { preset: 'custom', width: 320, height: 180, fps: 60, bitrateKbps: 1000, codec: 'h264' });
    for (let i = 0; i < 200 && seen.length < count; i++) await sleep(10);
    await link.stop();
    return seen.slice(0, count);
  };

  it('gives every frame the console\'s index; as before every frame is a key frame that builds on nothing', async () => {
    assert.deepEqual(await frames(new FakeLink(), 3), [[1, null, true, 1], [2, null, true, 2], [3, null, true, 3]]);
  });

  it('with deltas: builds each frame on the one before, and after a report on the newest frame the other side has', async () => {
    const link = new FakeLink({ deltas: true, reactFrames: 0 });
    const all = frames(link, 12);
    for (let i = 0; i < 200 && link.sentRefs.size < 3; i++) await sleep(5);
    // Frame 3 is said to be missing, and with it whatever was made on top of it meanwhile.
    assert.equal(link.reportMissing(3, 3), true);
    const seen = await all;
    assert.deepEqual(seen.slice(0, 3), [[1, null, true, 1], [2, 1, false, 2], [3, 2, false, 3]]);
    const mended = seen.findIndex(([id, ref]) => id > 3 && ref === 2);
    assert.ok(mended > 2, 'a later frame builds on frame 2, the newest one that is not missing');
    for (let i = 3; i < mended; i++) assert.equal(seen[i]![1], seen[i]![0] - 1, 'until then each was made on the one before, as nothing had been said yet');
    for (let i = mended + 1; i < seen.length; i++) assert.deepEqual([seen[i]![1], seen[i]![2]], [seen[i]![0] - 1, false], 'and from there the stream goes on without a key frame');
    assert.deepEqual(link.missingReports, [[3, 3]]);
  });
});

describe('page recovery: through a real socket, against the test double that says what its frames build on', () => {
  it('the page gets only frames it can decode, and the picture comes back without a key frame', async () => {
    const { mock, ids, keys, recovery } = await watch('corrupt-report');
    assert.ok(recovery.gaps! >= 3, `frames were left out ${recovery.gaps} times`);
    const got = new Set(ids);
    for (const id of ids) {
      const ref = mock.sentRefs.get(id);
      assert.ok(keys.has(id) ? ref === null : ref !== null && ref !== undefined && got.has(ref), `frame ${id} builds on ${ref}, which the page was sent`);
    }
    assert.ok(ids.some((id, i) => i > 0 && id - ids[i - 1]! > 1), 'frames are missing in between');
    assert.deepEqual([...keys], [1], 'the first frame is the only key frame the page saw');
    assert.equal(mock.keyframeRequests, 0);
    assert.ok(mock.missingReports.length >= recovery.gaps!, 'the test double was told each time');
    assert.equal(recovery.mode, 'corrupt-report');
    assert.equal(recovery.onKeyframe, 0);
    assert.equal(recovery.fellBack, 0);
  });

  it('the usual way, for comparison: the same holes are mended by key frames', async () => {
    const { mock, ids, keys, recovery } = await watch('keyframe');
    assert.ok(recovery.gaps! >= 3);
    const got = new Set(ids);
    for (const id of ids) if (!keys.has(id)) assert.ok(got.has(mock.sentRefs.get(id)!), `frame ${id}`);
    assert.ok(keys.size >= 3, 'each time the picture came back on a key frame');
    assert.ok(mock.keyframeRequests >= 3);
    assert.deepEqual(mock.missingReports, []);
    assert.equal(recovery.onReference, 0);
  });
});

describe('page recovery: kept with the run', () => {
  const gap = (over: Partial<PageGap> = {}): PageGap => ({ cause: 'test', frames: 3, ms: 50, reports: 3, resumedOn: 'reference', fellBack: false, ...over });
  const recoveryOf = (r: StreamResearch, samples?: number): PageRecoveryReport | undefined => (r.snapshot(samples).leg as { recovery: PageRecoveryReport } | null)?.recovery;

  it('adds up the gaps, keeps each one, and says which way was in use', () => {
    const r = new StreamResearch();
    assert.equal(r.snapshot().leg, null, 'nothing to say before a frame was left out');
    r.setPageRecovery('corrupt-report');
    r.addPageGap(gap());
    r.addPageGap(gap({ cause: 'backlog', frames: 20, ms: 930, reports: 9, resumedOn: 'keyframe', fellBack: true }));
    r.notePageKeyframe(false);
    r.notePageKeyframe(true);
    assert.deepEqual(recoveryOf(r), {
      mode: 'corrupt-report',
      totals: { gaps: 2, frames: 23, reports: 12, onReference: 1, onKeyframe: 1, fellBack: 1, maxMs: 930, pageAsked: 2, pageAskedAfterReference: 1 },
      gaps: [{ t: 0, ...gap() }, { t: 0, cause: 'backlog', frames: 20, ms: 930, reports: 9, resumedOn: 'keyframe', fellBack: true }],
    });
    assert.equal(recoveryOf(r, 0)!.gaps.length, 2, 'the gaps are few and each one matters: they are not cut with the per-second series');
  });

  it('starts every stream with nothing left from the last one, and keeps the newest gaps of a long one', () => {
    const r = new StreamResearch();
    r.setPageRecovery('corrupt-report');
    for (let i = 0; i < PAGE_GAPS_KEPT + 5; i++) r.addPageGap(gap({ frames: i }));
    const kept = recoveryOf(r)!;
    assert.equal(kept.gaps.length, PAGE_GAPS_KEPT);
    assert.equal(kept.gaps[0]!.frames, 5);
    assert.equal(kept.totals.gaps, PAGE_GAPS_KEPT + 5, 'the totals count all of them');
    r.begin({ width: 960, height: 540, maxFps: 30, bitrateKbps: 4000, codec: 'h264' });
    assert.equal(r.snapshot().leg, null);
    assert.equal(r.leg.recovery.mode, 'keyframe', 'and the way is the usual one until the bridge says otherwise');
  });
});

describe('page recovery: starting the bridge', () => {
  it('refuses a way it does not know before anything is started', () => {
    // GTP_HOME points at nothing: even if the check were gone, no registered console could be reached from here.
    const home = mkdtempSync(path.join(tmpdir(), 'gtp-flag-'));
    try {
      const r = spawnSync(process.execPath, [path.join(root, 'src/bridge/main.ts'), '--page-recovery', 'corrupt', '--no-phone', '--no-handover', '--no-wake', '--no-locate', '--no-runs', '--port', '0'], { env: { ...process.env, GTP_HOME: home }, encoding: 'utf8', timeout: 20000 });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /--page-recovery must be "keyframe" \(the default\) or "corrupt-report"/);
      assert.equal(r.stdout, '', 'nothing was started');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('hands the experiment on to the bridge when asked, and not otherwise', async () => {
    // Started as anybody starts it, on this computer only, with a home of its own in which no console is registered:
    // nothing can be reached from it, and it is stopped as soon as it has said what it runs.
    const started = async (...flags: string[]): Promise<string> => {
      const home = mkdtempSync(path.join(tmpdir(), 'gtp-flag-'));
      const child = spawn(process.execPath, [path.join(root, 'src/bridge/main.ts'), ...flags, '--no-phone', '--no-handover', '--no-runs', '--port', '0'], { env: { ...process.env, GTP_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      try {
        for (let i = 0; i < 400 && !out.includes('Ctrl+C to stop') && child.exitCode === null; i++) await sleep(50);
      } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(null) : child.once('exit', resolve)));
        rmSync(home, { recursive: true, force: true });
      }
      return out;
    };
    const [on, off] = await Promise.all([started('--page-recovery', 'corrupt-report'), started()]);
    assert.match(on, /Ctrl\+C to stop/, 'the bridge started');
    assert.match(on, /EXPERIMENT \(page recovery: corrupt-report\)/, 'and it is the bridge itself that says so: the option reached it');
    assert.match(off, /Ctrl\+C to stop/);
    assert.doesNotMatch(off, /EXPERIMENT|TEST HOOK/, 'by default neither the experiment nor the test hook');
  });
});
