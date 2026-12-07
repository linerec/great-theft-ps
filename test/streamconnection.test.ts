// SPDX-License-Identifier: AGPL-3.0-only
//
// The stream connection against a simulated console that plays the other side of the set-up with the same building
// blocks (protobuf, ECDH, the packet cipher). This shows the client side is self-consistent and follows the reference's
// order, channels and splitting. It cannot show that a real console agrees.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BUTTON, emptyPadState } from '../src/engine/types.ts';
import type { TakionAvPacket } from '../src/console/av-packet.ts';
import { Ecdh } from '../src/console/ecdh.ts';
import { GKCrypt } from '../src/console/gkcrypt.ts';
import { encrypt, initAuth } from '../src/console/rpcrypt.ts';
import { DEFAULT_TUNING, StreamConnection, StreamError, type StreamTransport } from '../src/console/streamconnection.ts';
import { takionTransport } from '../src/console/takion-transport.ts';
import { CONTROLLER_TYPE, decodeTakionMessage, encodeTakionMessage, TAKION_PAYLOAD_TYPE, type TakionMessage } from '../src/console/takion-proto.ts';
import { H264_HEADER, videoPackets, type FrameKind } from './support/h264-frames.ts';

const SESSION_ID = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijkl'; // 74 characters, like a PS5's
const crypt = initAuth('ps5-1', Uint8Array.from({ length: 16 }, (_, i) => i), Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i));
const VIDEO_HEADER = Uint8Array.from([0, 0, 0, 1, 0x67, 1, 2, 3, 0, 0, 0, 1, 0x68, 4, 5]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Mode = 'ok' | 'refuse-version' | 'disconnect' | 'silent' | 'early-streaminfo';

/** The console's side of the transport. */
class FakeConsole implements StreamTransport {
  readonly version = 12;
  events: StreamTransport['events'] = {};
  mode: Mode;
  pieces: Array<{ cont: boolean; flags: number; channel: number; size: number }> = [];
  messages: Array<{ channel: number; msg: TakionMessage }> = [];
  launchSpec: Record<string, any> | null = null;
  big: TakionMessage | null = null;
  clientLocal: GKCrypt | null = null;
  consoleExpectsClientKey: Buffer | null = null;
  /** What the console encrypts its audio and video with (the client decrypts with the same cipher). */
  consoleCipher: GKCrypt | null = null;
  congestion: Array<[number, number]> = [];
  states: Uint8Array[] = [];
  history: Array<{ payload: Uint8Array; count: number }> = [];
  fecAwareReorder: boolean[] = [];
  closed = 0;
  /** The stream header the console announces. A test that sends frames gives a real one. */
  videoHeader: Uint8Array = VIDEO_HEADER;
  #partial: Buffer[] = [];

  constructor(mode: Mode = 'ok') {
    this.mode = mode;
  }
  /** One video frame as the console sends it: I, P (builds on the frame before) or R (on the frame six before). */
  sendVideo(kind: FrameKind, frameIndex: number): void {
    for (const packet of videoPackets(kind, frameIndex, this.consoleCipher!)) this.events.onAv?.(packet);
  }
  async connect(): Promise<void> {}
  sendMessageData(flags: number, channel: number, payload: Uint8Array): void {
    this.pieces.push({ cont: false, flags, channel, size: payload.length });
    this.#piece(flags, channel, payload);
  }
  sendMessageDataCont(flags: number, channel: number, payload: Uint8Array): void {
    this.pieces.push({ cont: true, flags, channel, size: payload.length });
    this.#piece(flags, channel, payload);
  }
  setCrypt(local: GKCrypt): void {
    this.clientLocal = local;
  }
  sendCongestion(received: number, lost: number): void {
    this.congestion.push([received, lost]);
  }
  sendFeedbackState(_seq: number, payload: Uint8Array): void {
    this.states.push(payload);
  }
  sendFeedbackHistory(_seq: number, payload: Uint8Array, count: number): void {
    this.history.push({ payload, count });
  }
  setFecAwareReorder(on: boolean): void {
    this.fecAwareReorder.push(on);
  }
  close(): void {
    this.closed++;
  }
  toClient(msg: TakionMessage): void {
    queueMicrotask(() => this.events.onProtobuf?.(encodeTakionMessage(msg)));
  }
  /** An audio packet as the console sends it: Opus frames (source units, then copies of the frames before them), encrypted. */
  sendAudio(frameIndex: number, sourceFrames: Uint8Array[], copies: Uint8Array[] = [], over: Partial<TakionAvPacket> = {}): void {
    const units = [...sourceFrames, ...copies];
    const unitSize = units[0]!.length;
    const data = Uint8Array.from(units.flatMap((u) => [...u]));
    const keyPos = 4096n;
    this.consoleCipher!.encrypt(keyPos + 16n, data); // the client decrypts at keyPos + one block
    this.events.onAv?.({
      packetIndex: 0, frameIndex, usesNaluInfoStructs: false, isVideo: false, isHaptics: false, unitIndex: 0,
      unitsInFrameTotal: units.length, unitsInFrameFec: (unitSize << 8) | (copies.length << 4) | sourceFrames.length,
      codec: 5, wordAt0x18: 0, adaptiveStreamIndex: 0, byteAt0x2c: 0, keyPos, data, ...over,
    });
  }
  #piece(flags: number, channel: number, payload: Uint8Array): void {
    this.#partial.push(Buffer.from(payload));
    if (flags !== 1) return;
    const msg = decodeTakionMessage(Buffer.concat(this.#partial.splice(0)));
    this.messages.push({ channel, msg });
    if (msg.type === TAKION_PAYLOAD_TYPE.BIG) this.#big(msg);
  }
  #streamInfo(): TakionMessage {
    return { type: TAKION_PAYLOAD_TYPE.STREAMINFO, streamInfoPayload: { resolution: [{ width: 1280, height: 720, videoHeader: this.videoHeader }], audioHeader: new Uint8Array(14).fill(7), audioChannel: [] } };
  }
  #big(msg: TakionMessage): void {
    this.big = msg;
    const b = msg.bigPayload!;
    // Read the launch spec the way a console would: XOR with the key stream of counter 0.
    const enc = Buffer.from(b.launchSpec, 'base64');
    const stream = encrypt(crypt, 0, new Uint8Array(enc.length));
    const text = Buffer.from(enc.map((x, i) => x ^ stream[i]!)).toString('latin1');
    assert.equal(text.at(-1), '\0', 'the launch spec ends with a zero byte');
    this.launchSpec = JSON.parse(text.slice(0, -1));
    const handshakeKey = Buffer.from(this.launchSpec!.handshakeKey, 'base64');

    if (this.mode === 'silent') return;
    if (this.mode === 'disconnect') return this.toClient({ type: TAKION_PAYLOAD_TYPE.DISCONNECT, disconnectPayload: { reason: 'Server shutting down' } });
    if (this.mode === 'early-streaminfo') this.toClient(this.#streamInfo());

    const ecdh = new Ecdh();
    const mine = ecdh.getLocalPubKey(handshakeKey);
    const secret = ecdh.deriveSecret(b.ecdhPubKey!, handshakeKey, b.ecdhSig!);
    this.consoleExpectsClientKey = new GKCrypt(2, handshakeKey, secret).keyBase;
    this.consoleCipher = new GKCrypt(3, handshakeKey, secret);
    this.toClient({
      type: TAKION_PAYLOAD_TYPE.BANG,
      bangPayload: { serverVersion: 12, token: 0, encryptedKeyAccepted: true, versionAccepted: this.mode !== 'refuse-version', sessionKey: b.sessionKey, ecdhPubKey: mine.publicKey, ecdhSig: mine.signature },
    });
    if (this.mode === 'ok') setTimeout(() => this.toClient(this.#streamInfo()), 5);
  }
}

const connection = (transport: StreamTransport, over: Partial<ConstructorParameters<typeof StreamConnection>[0]> = {}): StreamConnection =>
  new StreamConnection({
    transport, target: 'ps5-1', sessionId: SESSION_ID, sessionCrypt: crypt,
    video: { width: 1280, height: 720, maxFps: 60, bitrateKbps: 10000, codec: 'h264' },
    tuning: { heartbeatIntervalMs: 20, congestionIntervalMs: 20 },
    expectTimeoutMs: 300,
    ...over,
  });
const types = (f: FakeConsole, channel?: number): number[] => f.messages.filter((m) => channel === undefined || m.channel === channel).map((m) => m.msg.type);

describe('stream connection: set-up against a simulated console', () => {
  it('counts what the console sent for the pad: rumble with its strongest motor, pad info, trigger effects', async () => {
    const fake = new FakeConsole();
    const got: Array<[number, number]> = [];
    const c = connection(fake, { onRumble: (l, r) => got.push([l, r]) });
    await c.start();
    try {
      fake.events.onRumble!(30, 200);
      fake.events.onRumble!(0, 0);
      fake.events.onPadData!('triggerEffects');
      assert.deepEqual(got, [[30, 200], [0, 0]]);
      assert.deepEqual(c.stats.snapshot(0).pad, { rumble: 2, strongest: 200, hapticsFrames: 0, padInfo: 0, triggerEffects: 1 });
    } finally {
      c.stop();
    }
  });

  it('sends BIG, completes the key exchange, answers the stream info and keeps the stream alive', async () => {
    const fake = new FakeConsole();
    const lines: string[] = [];
    const c = connection(fake, { log: (l) => lines.push(l) });
    await c.start();
    try {
      assert.equal(c.state, 'streaming');
      // BIG as the reference builds it.
      const big = fake.big!.bigPayload!;
      assert.equal(big.clientVersion, 12);
      assert.equal(big.sessionKey, SESSION_ID);
      assert.deepEqual([...big.encryptedKey], [0, 0, 0, 0]);
      assert.equal(big.ecdhPubKey!.length, 65);
      assert.equal(big.ecdhSig!.length, 32);
      assert.deepEqual(fake.launchSpec!.streamResolutions[0], { resolution: { width: 1280, height: 720 }, maxFps: 60, score: 10 });
      assert.equal(fake.launchSpec!.network.bwKbpsSent, 10000);
      assert.equal(fake.launchSpec!.network.mtu, 1454);
      assert.equal(fake.launchSpec!.videoCodec, 'avc');
      // Both sides ended up with the same cipher for what the client sends.
      assert.deepEqual(fake.clientLocal!.keyBase, fake.consoleExpectsClientKey);
      assert.equal(fake.clientLocal!.index, 2);
      // The answers to the stream info: acknowledgement on channel 9, the rest on channel 1.
      assert.deepEqual(types(fake, 9), [TAKION_PAYLOAD_TYPE.STREAMINFOACK]);
      const ch1 = fake.messages.filter((m) => m.channel === 1).map((m) => m.msg);
      assert.equal(ch1[0]!.type, TAKION_PAYLOAD_TYPE.BIG);
      // A PS5 is told the pad is a DualSense, as chiaki-ng does: only then does a PS5 game send its vibration.
      assert.deepEqual(ch1[1]!.controllerConnectionPayload, { connected: true, controllerType: CONTROLLER_TYPE.DUALSENSE });
      assert.deepEqual([...ch1[2]!.streamInfoPayload!.audioHeader], [0x01, 0x10, 0x00, 0x00, 0xbb, 0x80, 0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x00, 0x01]);
      assert.deepEqual(c.profiles.map((p) => [p.width, p.height, p.header.length]), [[1280, 720, VIDEO_HEADER.length]]);
      await sleep(90);
      assert.ok(types(fake, 1).filter((t) => t === TAKION_PAYLOAD_TYPE.HEARTBEAT).length >= 2, 'heartbeats on channel 1');
      assert.ok(fake.congestion.length >= 2, 'congestion reports');
      assert.deepEqual(Object.keys(c.stats.stages).filter((k) => k !== 'first-frame'), ['transport', 'bang', 'streaminfo']);
      const log = lines.join('\n');
      for (const secret of [SESSION_ID, big.launchSpec.slice(0, 24), fake.launchSpec!.handshakeKey]) assert.ok(!log.includes(secret), 'no secret in the log');
    } finally {
      c.stop();
    }
  });

  it('tells the transport how to order video packets: the reference\'s way unless the tuning says otherwise', () => {
    assert.equal(DEFAULT_TUNING.fecAwareReorder, false);
    const byDefault = new FakeConsole();
    connection(byDefault);
    assert.deepEqual(byDefault.fecAwareReorder, [false]);
    const asked = new FakeConsole();
    connection(asked, { tuning: { fecAwareReorder: true } });
    assert.deepEqual(asked.fecAwareReorder, [true]);

    // The real transport passes it on to its reorder queue (nothing is sent: it is never connected).
    const real = takionTransport({ host: '127.0.0.1', protocolVersion: 12 });
    assert.equal(real.takion.videoReorder.fecAware, false);
    connection(real, { tuning: { fecAwareReorder: true } });
    assert.equal(real.takion.videoReorder.fecAware, true);
  });

  it('passes the console\'s rumble on while it streams, and not after it stopped', async () => {
    const fake = new FakeConsole();
    const got: Array<[number, number]> = [];
    const c = connection(fake, { onRumble: (l, r) => got.push([l, r]) });
    await c.start();
    fake.events.onRumble!(200, 30);
    c.stop();
    fake.events.onRumble?.(1, 1);
    assert.deepEqual(got, [[200, 30]]);
  });

  it('splits BIG over the MTU the way the reference does', async () => {
    const fake = new FakeConsole();
    const c = connection(fake, { mtuIn: 600, mtuOut: 600 });
    await c.start();
    c.stop();
    const big = fake.pieces.filter((p) => p.channel === 1).slice(0, fake.pieces.findIndex((p) => p.flags === 1) + 1);
    assert.ok(big.length >= 3, 'needs several pieces at this MTU');
    assert.deepEqual([big[0]!.cont, big[0]!.flags, big[0]!.size], [false, 0, 600 - 50 - 26], 'first piece: MTU - 50 - 26, to be continued');
    for (const p of big.slice(1, -1)) assert.deepEqual([p.cont, p.flags, p.size], [true, 0, 600 - 50 - 25], 'middle pieces: MTU - 50 - 25');
    assert.deepEqual([big.at(-1)!.cont, big.at(-1)!.flags], [true, 1], 'last piece closes the message');
    assert.equal(fake.launchSpec!.network.mtu, 600);
  });

  it('accepts a stream info that arrives before the BANG', async () => {
    const fake = new FakeConsole('early-streaminfo');
    const c = connection(fake);
    await c.start();
    assert.equal(c.profiles.length, 1);
    c.stop();
  });

  it('reports what the console did when it does not go along', async () => {
    const refused = connection(new FakeConsole('refuse-version'));
    await assert.rejects(refused.start(), (e: unknown) => e instanceof StreamError && e.code === 'rejected' && /version/.test(e.message));
    const gone = new FakeConsole('disconnect');
    await assert.rejects(connection(gone).start(), (e: unknown) => e instanceof StreamError && e.code === 'disconnected' && /Server shutting down/.test(e.message));
    assert.equal(gone.closed, 1, 'the transport is closed');
    await assert.rejects(connection(new FakeConsole('silent')).start(), (e: unknown) => e instanceof StreamError && e.code === 'timeout' && /BANG/.test(e.message));
  });

  it('fails cleanly when the transport does not connect', async () => {
    const fake = new FakeConsole();
    fake.connect = async () => {
      throw new Error('no route');
    };
    await assert.rejects(connection(fake).start(), (e: unknown) => e instanceof StreamError && e.code === 'transport' && /no route/.test(e.message));
  });
});

describe('stream connection: while streaming', () => {
  it('sends a button press as a history event and a stick move as state', async () => {
    const fake = new FakeConsole();
    const c = connection(fake);
    await c.start();
    try {
      const pad = emptyPadState();
      pad.buttons = BUTTON.cross;
      pad.leftX = 0.5;
      c.setPad(pad);
      await sleep(60);
      assert.ok(fake.history.length >= 1, 'a history packet for the button');
      assert.ok(fake.history[0]!.count >= 1);
      assert.ok(fake.states.length >= 1, 'a state packet for the stick');
      assert.equal(fake.states.at(-1)!.length, 0x1c, 'the PS5 state layout');
    } finally {
      c.stop();
    }
  });

  it('asks for a key frame on channel 2 and counts it', async () => {
    const fake = new FakeConsole();
    const c = connection(fake);
    await c.start();
    c.requestKeyframe();
    assert.deepEqual(types(fake, 2), [TAKION_PAYLOAD_TYPE.IDRREQUEST]);
    assert.equal(c.stats.totals.idrRequests, 1);
    assert.ok(c.stats.snapshot().events.some((e) => e.kind === 'idr-request'));
    c.stop();
  });

  it('reports frames that did not reach the page with the message the video receiver uses, both ends included, also across the wrap', async () => {
    const fake = new FakeConsole();
    const c = connection(fake);
    assert.equal(c.reportMissingFrames(5, 7), false, 'not before the stream is up');
    await c.start();
    const corrupt = (): Array<[number, number]> => fake.messages.filter((m) => m.msg.type === TAKION_PAYLOAD_TYPE.CORRUPTFRAME).map((m) => [m.msg.corruptPayload!.start, m.msg.corruptPayload!.end]);
    try {
      assert.equal(c.reportMissingFrames(5, 7), true);
      assert.equal(c.reportMissingFrames(9, 9), true, 'one frame: start and end are the same');
      assert.equal(c.reportMissingFrames(65535, 0), true, 'two frames across the wrap: the start is above the end');
      assert.deepEqual(corrupt(), [[5, 7], [9, 9], [65535, 0]]);
      assert.deepEqual(types(fake, 2), [TAKION_PAYLOAD_TYPE.CORRUPTFRAME, TAKION_PAYLOAD_TYPE.CORRUPTFRAME, TAKION_PAYLOAD_TYPE.CORRUPTFRAME], 'on channel 2, where the receiver\'s own reports go');
      for (const [start, end] of [[-1, 3], [3, 65536], [1.5, 3], [Number.NaN, 3], [0, 0x8000], [10, 9]]) {
        assert.equal(c.reportMissingFrames(start!, end!), false, `${start}..${end} is no range of frames`);
      }
      assert.equal(corrupt().length, 3, 'and nothing was sent for those');
      assert.equal(c.stats.totals.corruptReports, 0, 'not counted with what was lost between the console and here');
      assert.deepEqual(c.stats.snapshot().events.filter((e) => e.kind === 'page-missing').map((e) => e.detail), ['5..7', '9..9', '65535..0']);
    } finally {
      c.stop(); // its timers would keep a failing test from ending
    }
    assert.equal(c.reportMissingFrames(5, 7), false, 'nor after it ended');
  });

  it('says of every frame handed out which frame it builds on', async () => {
    const fake = new FakeConsole();
    fake.videoHeader = H264_HEADER;
    const seen: Array<[number, boolean, number | null]> = [];
    const c = connection(fake, { onFrame: (f) => seen.push([f.frameIndex, f.key, f.info.referenceFrameIndex]) });
    await c.start();
    try {
      // A console that was told frames 2 to 6 are missing builds frame 7 on frame 1.
      [...'IPPPPPPRP'].forEach((kind, i) => fake.sendVideo(kind as FrameKind, i));
      assert.deepEqual(seen, [[0, true, null], [1, false, 0], [2, false, 1], [3, false, 2], [4, false, 3], [5, false, 4], [6, false, 5], [7, false, 1], [8, false, 7]]);
    } finally {
      c.stop();
    }
  });

  it('on stop: lets go of the buttons, tells the console, closes the transport, and does not call onClosed', async () => {
    const fake = new FakeConsole();
    let closedCalls = 0;
    const c = connection(fake, { onClosed: () => closedCalls++ });
    await c.start();
    const pad = emptyPadState();
    pad.buttons = BUTTON.cross;
    c.setPad(pad);
    await sleep(40);
    const before = fake.history.length;
    c.stop();
    assert.ok(fake.history.length > before, 'the release went out');
    const last = fake.messages.at(-1)!;
    assert.equal(last.msg.type, TAKION_PAYLOAD_TYPE.DISCONNECT);
    assert.equal(last.msg.disconnectPayload!.reason, 'Client Disconnecting');
    assert.equal(fake.closed, 1);
    assert.equal(c.state, 'closed');
    assert.equal(closedCalls, 0);
    const heartbeats = types(fake, 1).filter((t) => t === TAKION_PAYLOAD_TYPE.HEARTBEAT).length;
    await sleep(60);
    assert.equal(types(fake, 1).filter((t) => t === TAKION_PAYLOAD_TYPE.HEARTBEAT).length, heartbeats, 'nothing is sent after stop');
  });

  it('tells the owner when the console ends the stream', async () => {
    const fake = new FakeConsole();
    let reason = '';
    const c = connection(fake, { onClosed: (r) => (reason = r) });
    await c.start();
    fake.toClient({ type: TAKION_PAYLOAD_TYPE.DISCONNECT, disconnectPayload: { reason: 'Remote Play ended on the console' } });
    await sleep(20);
    assert.equal(c.state, 'closed');
    assert.match(reason, /Remote Play ended on the console/);
    assert.ok(c.stats.snapshot().events.some((e) => e.kind === 'console-disconnect'));
  });

  it('ignores audio/video packets before the key exchange and after closing', async () => {
    const fake = new FakeConsole('silent');
    const c = connection(fake);
    const started = c.start().catch(() => {});
    const packet: TakionAvPacket = { packetIndex: 0, frameIndex: 0, usesNaluInfoStructs: false, isVideo: true, isHaptics: false, unitIndex: 0, unitsInFrameTotal: 1, unitsInFrameFec: 0, codec: 0, wordAt0x18: 0, adaptiveStreamIndex: 0, byteAt0x2c: 0, keyPos: 0n, data: new Uint8Array(8) };
    fake.events.onAv?.(packet);
    await started;
    fake.events.onAv?.(packet);
    assert.equal(c.stats.totals.frames, 0);
  });
});

describe('stream connection: the console\'s sound', () => {
  const frame = (n: number): Uint8Array => Uint8Array.from([n, 0xaa, 0xbb, 0xcc]);

  it('reports the audio header once and hands out the Opus frames in order, decrypted, with the counts in the statistics', async () => {
    const fake = new FakeConsole();
    const headers: unknown[] = [];
    const out: Array<number[] | null> = [];
    const c = connection(fake, { onAudioHeader: (h) => headers.push(h), onAudio: (f) => out.push(f ? [...f] : null) });
    await c.start();
    try {
      assert.deepEqual(headers, [{ channels: 7, bits: 7, rate: 0x07070707, frameSize: 0x07070707, unknown: 0x07070707 }], 'what the stream info carried (the fake fills it with 7)');
      assert.deepEqual(c.stats.snapshot().audio.header, { channels: 7, bits: 7, rate: 0x07070707, frameSize: 0x07070707 });
      for (const n of [0, 1, 2]) fake.sendAudio(n, [frame(n)]);
      assert.deepEqual(out, [[0, 0xaa, 0xbb, 0xcc], [1, 0xaa, 0xbb, 0xcc], [2, 0xaa, 0xbb, 0xcc]], 'decrypted and in order');
      // Packet 3 is lost; packet 5 carries a copy of 3 (and 4, which it also covers).
      fake.sendAudio(4, [frame(4)]);
      fake.sendAudio(5, [frame(5)]);
      const a = c.stats.snapshot().audio;
      assert.equal(a.frames, 5);
      assert.equal(a.concealed, 1, 'frame 3 never came and was announced as lost');
      assert.equal(a.bytes, 5 * 4);
      assert.deepEqual(out.map((f) => (f ? f[0] : null)), [0, 1, 2, null, 4, 5]);
    } finally {
      c.stop();
    }
  });

  it('makes a lost packet good from the copies in the next one', async () => {
    const fake = new FakeConsole();
    const out: Array<number | null> = [];
    const c = connection(fake, { onAudio: (f) => out.push(f ? f[0]! : null) });
    await c.start();
    try {
      for (const n of [0, 1, 2]) fake.sendAudio(n, [frame(n)]);
      fake.sendAudio(5, [frame(5)], [frame(3), frame(4)]); // 3 and 4 were lost
      assert.deepEqual(out, [0, 1, 2, 3, 4, 5]);
      assert.equal(c.stats.snapshot().audio.concealed, 0);
    } finally {
      c.stop();
    }
  });

  it('turns a PS5 game\'s haptics into rumble for the page, and stops it when the stream ends', async () => {
    const fake = new FakeConsole();
    const got: Array<[number, number]> = [];
    const c = connection(fake, { onRumble: (l, r) => got.push([l, r]) });
    await c.start();
    // 30 stereo samples of 16 bits (10 ms at 3 kHz), every sample +-8000: strength 16000, the top 8 bits 62.
    const loud = new Uint8Array(120);
    const v = new DataView(loud.buffer);
    for (let i = 0; i < 60; i++) v.setInt16(i * 2, i % 2 ? -8000 : 8000, true);
    try {
      for (const n of [1, 2, 3]) fake.sendAudio(n, [loud], [], { isHaptics: true });
      assert.deepEqual(got, [[62, 62]]);
      assert.equal(c.stats.snapshot(0).pad.hapticsFrames, 3);
    } finally {
      c.stop();
    }
    assert.deepEqual(got, [[62, 62], [0, 0]], 'the motors are stopped with the stream');
  });

  it('tells a console the pad is a DUALSHOCK 4 when asked to (dualsense: false)', async () => {
    const fake = new FakeConsole();
    const c = connection(fake, { dualsense: false });
    await c.start();
    try {
      const ch1 = fake.messages.filter((m) => m.channel === 1).map((m) => m.msg);
      assert.deepEqual(ch1[1]!.controllerConnectionPayload, { connected: true, controllerType: CONTROLLER_TYPE.DUALSHOCK4 });
    } finally {
      c.stop();
    }
  });

  it('does not play the controller\'s vibration channel, and refuses a packet whose sizes do not add up', async () => {
    const fake = new FakeConsole();
    const out: unknown[] = [];
    const lines: string[] = [];
    const c = connection(fake, { onAudio: (f) => out.push(f), log: (l) => lines.push(l) });
    await c.start();
    try {
      for (const n of [0, 1, 2]) fake.sendAudio(n, [frame(n)], [], { isHaptics: true });
      assert.deepEqual(out, []);
      fake.sendAudio(0, [frame(0)], [], { unitsInFrameTotal: 3 });
      assert.deepEqual(out, []);
      assert.ok(lines.some((l) => /audio: .*do not add up/.test(l)));
    } finally {
      c.stop();
    }
  });

  it('counts the audio packets in the congestion report the console gets, as the reference does', async () => {
    const fake = new FakeConsole();
    const c = connection(fake);
    await c.start();
    try {
      for (const n of [0, 1, 2, 3, 4]) fake.sendAudio(n, [frame(n)]);
      await sleep(80);
      assert.ok(fake.congestion.length > 0, 'a report was sent');
      assert.ok(fake.congestion.some(([received]) => received > 0), 'and it counts the audio packets that arrived');
    } finally {
      c.stop();
    }
  });
});
