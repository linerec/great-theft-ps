// SPDX-License-Identifier: AGPL-3.0-only
//
// The hand-written WebRTC data channel (src/bridge/rtc/): STUN against the RFC's own sample, the TLS PRF against a
// published vector, the certificate, the SDP, and the SCTP sender's recovery against a scripted browser. The whole
// thing against a real Chrome is in `npm run e2e` (the picture goes over it there).

import assert from 'node:assert/strict';
import { createHash, createHmac, X509Certificate } from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { describe, it, type TestContext } from 'node:test';

import { makeCertificate } from '../src/bridge/rtc/cert.ts';
import { DtlsServer, parseClientHello, prf } from '../src/bridge/rtc/dtls.ts';
import { buildAnswer, parseOffer, RtcPeer } from '../src/bridge/rtc/peer.ts';
import { rtcPlace } from '../src/bridge/rtc/addresses.ts';
import { crc32c, MAX_SCTP_MESSAGE, SctpAssociation } from '../src/bridge/rtc/sctp.ts';
import { bindingSuccess, checkIntegrity, isStun, parseStun, readCheck } from '../src/bridge/rtc/stun.ts';
import { CODEC, decodeAudio, encodeAudio, encodeParts, encodePong, encodeSound, encodeVideo, MSG, PART_PAYLOAD, PartAssembler, RTC_VIDEO_LIFETIME_MS, SoundOrder } from '../src/bridge/protocol.ts';

// RFC 5769 2.1: a Binding request with USERNAME "evtj:h6vY", made with the password "VOkJxbRl1RmTxUk/WvJxBt".
const RFC5769_REQUEST = Buffer.from(
  '000100582112a442b7e7a701bc34d686fa87dfae802200105354554e207465737420636c69656e74002400046e0001ff80290008932ff9b151263b36000600096576746a3a68367659202020000800149aeaa70cbfd8cb56781ef2b5b2d3f249c1b571a280280004e57a3bcf',
  'hex',
);

describe('STUN for ICE-lite', () => {
  it('reads the RFC 5769 sample request and checks its integrity and fingerprint', () => {
    assert.ok(isStun(RFC5769_REQUEST));
    const check = readCheck(RFC5769_REQUEST, 'evtj', 'VOkJxbRl1RmTxUk/WvJxBt');
    assert.ok(check);
    assert.equal(check.remoteUfrag, 'h6vY');
    assert.equal(check.useCandidate, false);
  });

  it('does not answer a check made with another password or for another user name', () => {
    assert.equal(readCheck(RFC5769_REQUEST, 'evtj', 'not the password'), null);
    assert.equal(readCheck(RFC5769_REQUEST, 'abcd', 'VOkJxbRl1RmTxUk/WvJxBt'), null);
    const damaged = Buffer.from(RFC5769_REQUEST);
    damaged[30]! ^= 1;
    assert.equal(readCheck(damaged, 'evtj', 'VOkJxbRl1RmTxUk/WvJxBt'), null);
  });

  it('answers with the address the check came from, signed with our password', () => {
    const txid = RFC5769_REQUEST.subarray(8, 20);
    const answer = bindingSuccess(Buffer.from(txid), '192.168.1.50', 54321, 'secret');
    const m = parseStun(answer);
    assert.ok(m);
    assert.equal(m.type, 0x0101);
    assert.ok(checkIntegrity(m, 'secret'));
    assert.equal(checkIntegrity(m, 'other'), false);
    const xor = m.attrs.find((a) => a.type === 0x0020)!.value;
    assert.equal(xor.readUInt16BE(2) ^ 0x2112, 54321);
    assert.deepEqual([...xor.subarray(4, 8)].map((b, i) => b ^ [0x21, 0x12, 0xa4, 0x42][i]!), [192, 168, 1, 50]);
  });
});

describe('DTLS pieces', () => {
  it('computes the TLS 1.2 PRF (SHA-256) of the published test vector', () => {
    const out = prf(Buffer.from('9bbe436ba940f017b17652849a71db35', 'hex'), 'test label', Buffer.from('a0ba9f936cda311827a6f796ffd5198c', 'hex'), 100);
    assert.equal(out.length, 100);
    assert.equal(out.subarray(0, 16).toString('hex'), 'e3f229ba727be17b8d122620557cd453');
  });

  it('makes a certificate that parses, is signed by its own key, and whose fingerprint SDP can carry', () => {
    const c = makeCertificate();
    const x = new X509Certificate(c.der);
    assert.ok(x.verify(x.publicKey));
    assert.equal(c.fingerprint, x.fingerprint256);
    assert.match(c.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });

  it('reads what a ClientHello offers', () => {
    const ext = (type: number, value: Buffer): Buffer => Buffer.concat([Buffer.from([type >> 8, type & 0xff, value.length >> 8, value.length & 0xff]), value]);
    const exts = Buffer.concat([ext(0x0017, Buffer.alloc(0)), ext(0x000a, Buffer.from([0, 4, 0, 29, 0, 23])), ext(0x000e, Buffer.from([0, 4, 0, 7, 0, 1, 0]))]);
    const body = Buffer.concat([Buffer.from([0xfe, 0xfd]), Buffer.alloc(32, 7), Buffer.from([0]), Buffer.from([0]), Buffer.from([0, 4, 0xc0, 0x2b, 0xc0, 0x2f]), Buffer.from([1, 0]), Buffer.from([exts.length >> 8, exts.length & 0xff]), exts]);
    const hello = parseClientHello(body);
    assert.ok(hello);
    assert.deepEqual(hello.suites, [0xc02b, 0xc02f]);
    assert.deepEqual(hello.groups, [29, 23]);
    assert.deepEqual(hello.srtp, [7, 1]);
    assert.equal(hello.ems, true);
  });
});

const OFFER = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:Ab3/',
  'a=ice-pwd:x9c+kO1J2d3e4f5g6h7i8j9k',
  'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${Array.from({ length: 32 }, (_, i) => (i * 7).toString(16).padStart(2, '0').toUpperCase()).join(':')}`,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  '',
].join('\r\n');

describe('the offer and the answer', () => {
  it('takes what it needs from a browser offer', () => {
    const o = parseOffer(OFFER);
    assert.ok(o);
    assert.equal(o.ufrag, 'Ab3/');
    assert.equal(o.pwd, 'x9c+kO1J2d3e4f5g6h7i8j9k');
    assert.equal(o.mid, '0');
    assert.equal(o.fingerprint.split(':').length, 32);
  });

  it('refuses an offer without a data channel or with another hash', () => {
    assert.equal(parseOffer(OFFER.replace('m=application 9 UDP/DTLS/SCTP', 'm=audio 9 UDP/TLS/RTP/SAVPF')), null);
    assert.equal(parseOffer(OFFER.replace('sha-256', 'sha-1')), null);
    assert.equal(parseOffer(OFFER.replace(/a=ice-pwd:.*\r\n/, '')), null);
  });

  it('answers as an ICE-lite, passive DTLS side with one host candidate per address', () => {
    const a = buildAnswer({ ufrag: 'u1', pwd: 'p'.repeat(32), fingerprint: 'AB:CD', mid: '0', port: 8788, addresses: ['192.168.1.20', '100.64.0.2'] });
    assert.match(a, /\r\na=ice-lite\r\n/);
    assert.match(a, /\r\na=setup:passive\r\n/);
    assert.match(a, /\r\na=mid:0\r\n/);
    assert.match(a, /a=candidate:1 1 udp \d+ 192\.168\.1\.20 8788 typ host\r\n/);
    assert.match(a, /a=candidate:2 1 udp \d+ 100\.64\.0\.2 8788 typ host\r\n/);
    assert.ok(a.endsWith('a=end-of-candidates\r\n'));
  });

  it('offers the home network first, the tailnet next, Docker last, and loopback only to a page on this computer', () => {
    const nets = {
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      ts0: [{ address: '100.64.0.2', family: 'IPv4', internal: false }],
      eth0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;
    assert.deepEqual(rtcPlace({ local: '127.0.0.1', remote: '192.168.1.30', loopbackOnly: false }, nets), { bindHost: '0.0.0.0', addresses: ['192.168.1.20', '100.64.0.2', '172.17.0.1'] });
    assert.deepEqual(rtcPlace({ local: '127.0.0.1', remote: '127.0.0.1', loopbackOnly: false }, nets).addresses.at(-1), '127.0.0.1');
    assert.deepEqual(rtcPlace({ local: '::ffff:100.64.0.2', remote: '100.64.0.9', loopbackOnly: false }, nets).addresses[0], '100.64.0.2');
    assert.deepEqual(rtcPlace({ local: '127.0.0.1', remote: '127.0.0.1', loopbackOnly: true }, nets), { bindHost: '127.0.0.1', addresses: ['127.0.0.1'] });
  });
});

describe('the peer handshake deadline', () => {
  async function rig(ctx: TestContext) {
    ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100_000 });
    // In-memory datagrams keep the deadline checks independent of whether the test machine permits UDP sockets.
    const socket = Object.assign(new EventEmitter(), {
      bind: (_port: number, _host: string, ready: () => void) => ready(),
      address: () => ({ port: 12345 }),
      send: ctx.mock.fn(),
      close: ctx.mock.fn(),
    });
    ctx.mock.method(dgram, 'createSocket', () => socket as unknown as dgram.Socket);
    const peer = await RtcPeer.start({ offer: OFFER, addresses: ['127.0.0.1'], bindHost: '127.0.0.1' });
    assert.ok(peer);
    ctx.after(() => peer.close());
    const ended = ctx.mock.fn();
    peer.onClose = ended;
    return { peer, socket, ended };
  }

  it('closes an unheard peer after ten seconds and ends it only once', async (ctx) => {
    const { socket, ended } = await rig(ctx);
    ctx.mock.timers.tick(9999);
    assert.equal(ended.mock.callCount(), 0);
    ctx.mock.timers.tick(1);
    assert.equal(ended.mock.callCount(), 1);
    assert.match(ended.mock.calls[0]!.arguments[0], /handshake.*timed out/);
    assert.equal(socket.close.mock.callCount(), 1);
    ctx.mock.timers.tick(60_000);
    assert.equal(ended.mock.callCount(), 1);
  });

  it('does not let a valid STUN check extend an unfinished DTLS handshake', async (ctx) => {
    const { peer, socket, ended } = await rig(ctx);
    const { ufrag, pwd } = parseOffer(peer.answer)!;
    const username = Buffer.from(`${ufrag}:browser`);
    const check = Buffer.alloc(20 + 4 + ((username.length + 3) & ~3) + 24);
    check.writeUInt16BE(1, 0);
    check.writeUInt16BE(check.length - 20, 2);
    check.writeUInt32BE(0x2112a442, 4);
    check.writeUInt16BE(6, 20);
    check.writeUInt16BE(username.length, 22);
    username.copy(check, 24);
    const mi = check.length - 24;
    check.writeUInt16BE(8, mi);
    check.writeUInt16BE(20, mi + 2);
    createHmac('sha1', pwd).update(check.subarray(0, mi)).digest().copy(check, mi + 4);
    ctx.mock.timers.tick(9000);
    socket.emit('message', check, { address: '127.0.0.1', port: 54321 });
    assert.equal(socket.send.mock.callCount(), 1, 'the valid check was answered');
    ctx.mock.timers.tick(999);
    assert.equal(ended.mock.callCount(), 0);
    ctx.mock.timers.tick(1);
    assert.equal(ended.mock.callCount(), 1);
    assert.match(ended.mock.calls[0]!.arguments[0], /handshake.*timed out/);
    assert.equal(socket.close.mock.callCount(), 1);
  });

  it('allows a finished DTLS handshake to outlive the deadline', async (ctx) => {
    const { ended } = await rig(ctx);
    ctx.mock.timers.tick(9000);
    ctx.mock.getter(DtlsServer.prototype, 'connected', () => true);
    ctx.mock.timers.tick(2000);
    assert.equal(ended.mock.callCount(), 0);
  });
});

// ------------------------------------------------------------------ SCTP against a scripted browser

/** Builds the browser's packets and reads ours. */
class FakeBrowser {
  tag = 0x11223344;
  tsn = 1000;
  ourTag = 0;
  seen: Array<{ type: number; flags: number; value: Buffer; length: number }> = [];

  packet(tag: number, chunks: Buffer[]): Buffer {
    const header = Buffer.alloc(12);
    header.writeUInt16BE(5000, 0);
    header.writeUInt16BE(5000, 2);
    header.writeUInt32BE(tag, 4);
    const p = Buffer.concat([header, ...chunks]);
    p.writeUInt32LE(crc32c(p), 8);
    return p;
  }

  chunk(type: number, flags: number, value: Buffer): Buffer {
    const out = Buffer.alloc(4 + ((value.length + 3) & ~3));
    out[0] = type;
    out[1] = flags;
    out.writeUInt16BE(4 + value.length, 2);
    value.copy(out, 4);
    return out;
  }

  read(p: Buffer): void {
    assert.equal(p.length % 4, 0, 'every packet is padded to four bytes');
    const sum = p.readUInt32LE(8);
    const copy = Buffer.from(p);
    copy.writeUInt32LE(0, 8);
    assert.equal(crc32c(copy), sum);
    let at = 12;
    while (at + 4 <= p.length) {
      const len = p.readUInt16BE(at + 2);
      this.seen.push({ type: p[at]!, flags: p[at + 1]!, value: Buffer.from(p.subarray(at + 4, at + len)), length: len });
      at += (len + 3) & ~3;
    }
  }

  sack(cum: number, gaps: Array<[number, number]> = []): Buffer {
    const v = Buffer.alloc(12 + gaps.length * 4);
    v.writeUInt32BE(cum >>> 0, 0);
    v.writeUInt32BE(1 << 20, 4);
    v.writeUInt16BE(gaps.length, 8);
    gaps.forEach(([s, e], i) => {
      v.writeUInt16BE(s, 12 + i * 4);
      v.writeUInt16BE(e, 14 + i * 4);
    });
    return this.packet(this.ourTag, [this.chunk(3, 0, v)]);
  }

  data(payload: Buffer): Buffer {
    const v = Buffer.alloc(12 + payload.length);
    v.writeUInt32BE(this.tsn++, 0);
    v.writeUInt32BE(53, 8);
    payload.copy(v, 12);
    return this.packet(this.ourTag, [this.chunk(0, 0x07, v)]);
  }
}

function connected(): { assoc: SctpAssociation; browser: FakeBrowser; clock: { t: number }; got: Buffer[]; firstTsn: number } {
  const browser = new FakeBrowser();
  const clock = { t: 0 };
  const got: Buffer[] = [];
  let opened = false;
  const assoc = new SctpAssociation({ send: (p) => browser.read(p), onOpen: () => (opened = true), onMessage: (_s, _p, d) => got.push(d), onClose: () => {}, now: () => clock.t, random: () => 0.5 });
  const init = Buffer.alloc(16);
  init.writeUInt32BE(browser.tag, 0);
  init.writeUInt32BE(1 << 20, 4);
  init.writeUInt16BE(1024, 8);
  init.writeUInt16BE(1024, 10);
  init.writeUInt32BE(browser.tsn, 12);
  assoc.receive(browser.packet(0, [browser.chunk(1, 0, init)]));
  const initAck = browser.seen.find((c) => c.type === 2)!;
  browser.ourTag = initAck.value.readUInt32BE(0);
  const firstTsn = initAck.value.readUInt32BE(12);
  // The State Cookie is the first parameter after the fixed part.
  const cookieLen = initAck.value.readUInt16BE(18) - 4;
  const cookie = initAck.value.subarray(20, 20 + cookieLen);
  assert.ok(initAck.value.includes(Buffer.from([0xc0, 0x00, 0x00, 0x04])), 'INIT-ACK says it understands FORWARD-TSN');
  assoc.receive(browser.packet(browser.ourTag, [browser.chunk(10, 0, cookie)]));
  assert.ok(opened && assoc.open);
  assert.ok(browser.seen.some((c) => c.type === 11), 'COOKIE-ACK');
  browser.seen = [];
  return { assoc, browser, clock, got, firstTsn };
}

const dataChunks = (b: FakeBrowser): Array<{ tsn: number; flags: number; length: number; value: Buffer }> =>
  b.seen.filter((c) => c.type === 0).map((c) => ({ tsn: c.value.readUInt32BE(0), flags: c.flags, length: c.length, value: c.value }));

describe('SCTP for the picture', () => {
  it('computes CRC32c (the check value of "123456789")', () => {
    assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  });

  it('sends every message as one unordered chunk, padded to four bytes whatever its size', () => {
    const { assoc, browser } = connected();
    assert.ok(assoc.send(0, 53, Buffer.alloc(1109, 1), 100));
    const [d] = dataChunks(browser);
    assert.ok(d);
    assert.equal(d.flags, 0x07);
    assert.equal(d.length, 16 + 1109);
    assert.equal(assoc.send(0, 53, Buffer.alloc(MAX_SCTP_MESSAGE + 1), 100), false, 'too big for one datagram');
  });

  it('hands over what the browser sends and acknowledges it, gaps included', () => {
    const { assoc, browser, got } = connected();
    assoc.receive(browser.data(Buffer.from([1, 2, 3])));
    browser.tsn++; // one lost on the way
    assoc.receive(browser.data(Buffer.from([4])));
    assert.deepEqual(got.map((g) => [...g]), [[1, 2, 3], [4]]);
    const sacks = browser.seen.filter((c) => c.type === 3);
    const last = sacks.at(-1)!.value;
    assert.equal(last.readUInt32BE(0), 1000, 'cumulative: the first one');
    assert.equal(last.readUInt16BE(8), 1, 'one gap block');
    assert.deepEqual([last.readUInt16BE(12), last.readUInt16BE(14)], [2, 2]);
  });

  it('sends a lost piece again as soon as a SACK shows the gap, and not twice within a round trip', () => {
    const { assoc, browser, clock, firstTsn } = connected();
    for (let i = 0; i < 3; i++) assoc.send(0, 53, Buffer.alloc(100, i), 400);
    browser.seen = [];
    clock.t = 30;
    // The browser got the first and the third: the second is missing.
    assoc.receive(browser.sack(firstTsn, [[2, 2]]));
    assert.deepEqual(dataChunks(browser).map((d) => d.tsn), [firstTsn + 1]);
    assoc.receive(browser.sack(firstTsn, [[2, 2]]));
    assert.equal(dataChunks(browser).length, 1, 'the copy is on its way');
    assoc.receive(browser.sack(firstTsn + 2));
    assert.equal(assoc.bufferedBytes, 0);
    assert.equal(assoc.stats.resent, 1);
  });

  it('gives up a piece after its deadline and tells the browser to stop waiting (FORWARD-TSN)', () => {
    const { assoc, browser, clock, firstTsn } = connected();
    assoc.send(0, 53, Buffer.alloc(100), 0); // a pong: never sent again
    assoc.send(0, 53, Buffer.alloc(100), 400);
    browser.seen = [];
    clock.t = 5;
    assoc.receive(browser.sack(firstTsn - 1, [[2, 2]]));
    assert.equal(dataChunks(browser).length, 0, 'not sent again');
    const forward = browser.seen.find((c) => c.type === 192);
    assert.ok(forward, 'FORWARD-TSN');
    assert.equal(forward.value.readUInt32BE(0), firstTsn + 1);
    assert.equal(assoc.stats.givenUp, 1);
    assert.equal(assoc.bufferedBytes, 0);
  });

  it('sends again on a timeout when no SACK comes, until the deadline', () => {
    const { assoc, browser, clock } = connected();
    assoc.send(0, 53, Buffer.alloc(100), 100);
    browser.seen = [];
    clock.t = 60;
    assoc.tick();
    assert.equal(dataChunks(browser).length, 1);
    clock.t = 400;
    assoc.tick();
    assert.equal(dataChunks(browser).length, 1, 'past the deadline: given up instead');
    assert.equal(assoc.stats.givenUp, 1);
  });
});

const message = (n: number, size: number): Uint8Array => Uint8Array.from({ length: size }, (_, i) => (i + n) & 0xff);
const video = (frameId: number, key = false, size = 4): Uint8Array => encodeVideo({ codec: CODEC.H264, key, frameId, inputSeq: 0, ptsMs: frameId }, message(frameId, size));

describe('a picture in pieces', () => {

  it('cuts a message into pieces that fit a datagram and puts them back together in order, whatever order they come in', () => {
    const a = new PartAssembler(600);
    const out: Uint8Array[] = [];
    a.onMessage = (m) => out.push(m);
    const m0 = message(0, PART_PAYLOAD * 2 + 5);
    const m1 = message(1, 10);
    const p0 = encodeParts(m0, 0);
    const p1 = encodeParts(m1, 1);
    assert.equal(p0.length, 3);
    assert.ok(p0.every((p) => p.length <= PART_PAYLOAD + 9 && p[0] === MSG.PART));
    a.push(p1[0]!, 0); // the next message is whole first: it waits for the one before
    a.push(p0[2]!, 1);
    a.push(p0[0]!, 2);
    assert.equal(out.length, 0);
    a.push(p0[1]!, 3);
    assert.deepEqual(out, [m0, m1]);
  });

  it('gives up a message that does not become whole while a later one is, and says so', () => {
    const a = new PartAssembler(600);
    const out: Uint8Array[] = [];
    let lost = 0;
    a.onMessage = (m) => out.push(m);
    a.onLost = (n) => (lost += n);
    const p0 = encodeParts(message(0, PART_PAYLOAD + 1), 0);
    a.push(p0[0]!, 0); // its second piece never comes
    a.push(encodeParts(message(1, 4), 1)[0]!, 10);
    a.tick(500);
    assert.equal(out.length, 0, 'still in time for the piece to be sent again');
    a.tick(620);
    assert.equal(lost, 1);
    assert.equal(out.length, 1);
    a.push(p0[1]!, 700); // too late now
    assert.equal(out.length, 1);
  });
});

describe('sound reordered over the data channel', () => {
  const sound = (seq: number): Uint8Array => encodeSound(seq, encodeAudio(Uint8Array.of(seq & 0xff)));

  it('waits for a frame that arrives one late, then hands both over in order', () => {
    const s = new SoundOrder(40);
    assert.deepEqual(s.push(sound(0), 0), [encodeAudio(Uint8Array.of(0))]);
    assert.deepEqual(s.push(sound(2), 10), []);
    assert.deepEqual(s.tick(49), []);
    assert.deepEqual(s.push(sound(1), 49), [encodeAudio(Uint8Array.of(1)), encodeAudio(Uint8Array.of(2))]);
    assert.equal(s.deadline, null);
    assert.deepEqual(s.tick(100), []);
    assert.deepEqual(s.push(sound(3), 100), [encodeAudio(Uint8Array.of(3))], 'in-order sound needs no wait');
  });

  it('reports only slots still missing at the deadline, even if nothing else arrives', () => {
    const s = new SoundOrder(40);
    s.push(sound(10), 0);
    assert.deepEqual(s.push(sound(13), 10), []);
    assert.deepEqual(s.push(sound(12), 20), []);
    assert.deepEqual(s.tick(49), []);
    assert.deepEqual(s.tick(50), [encodeAudio(null), encodeAudio(Uint8Array.of(12)), encodeAudio(Uint8Array.of(13))]);
    assert.equal(s.deadline, null);
    assert.deepEqual(s.push(sound(11), 60), [], 'a frame whose deadline passed cannot be played later');
  });

  it('keeps the original deadline across duplicates, newer frames and a partly filled gap', () => {
    const s = new SoundOrder(40);
    s.push(sound(0), 0);
    assert.deepEqual(s.push(sound(4), 0), []);
    assert.equal(s.deadline, 40, 'a clock starting at zero still starts the wait');
    assert.deepEqual(s.push(sound(4), 10), []);
    assert.deepEqual(s.push(sound(2), 20), []);
    assert.deepEqual(s.push(sound(5), 30), []);
    assert.equal(s.deadline, 40);
    assert.deepEqual(s.push(sound(1), 39), [encodeAudio(Uint8Array.of(1)), encodeAudio(Uint8Array.of(2))]);
    assert.equal(s.deadline, 40, 'frame 4 must not wait another 40 ms for frame 3');
    assert.deepEqual(s.tick(40), [encodeAudio(null), encodeAudio(Uint8Array.of(4)), encodeAudio(Uint8Array.of(5))]);
  });

  it('expires the gap before accepting a frame whose timer could not run in time', () => {
    const s = new SoundOrder(40);
    s.push(sound(0), 0);
    assert.deepEqual(s.push(sound(2), 10), []);
    assert.deepEqual(s.push(sound(1), 51), [encodeAudio(null), encodeAudio(Uint8Array.of(2))]);
    assert.deepEqual(s.push(sound(2), 52), [], 'a second copy is not played twice');
  });

  it('reorders across the 16-bit wrap and bounds silence after a large jump', () => {
    const s = new SoundOrder(40);
    s.push(sound(0xfffe), 0);
    assert.deepEqual(s.push(sound(0), 10), []);
    assert.deepEqual(s.push(sound(0xffff), 20), [encodeAudio(Uint8Array.of(0xff)), encodeAudio(Uint8Array.of(0))]);
    assert.deepEqual(s.push(sound(100), 30), []);
    assert.deepEqual(s.tick(70).map((m) => decodeAudio(m)!.lost), [true, true, true, true, true, false]);
  });
});

describe('a picture in pieces: key frames, the wait and the bounds', () => {
  it('hands over a complete key frame at once without asking for another, discarding older pictures and keeping newer ones', () => {
    for (const completeAt of [50, 1000]) {
      const a = new PartAssembler();
      const out: Uint8Array[] = [];
      const lost: number[] = [];
      a.onMessage = (m) => out.push(m);
      a.onLost = (n) => lost.push(n);
      const older = encodeParts(video(0, false, PART_PAYLOAD), 0);
      const key = video(2, true, PART_PAYLOAD);
      const recovery = encodeParts(key, 2);
      const newer = video(3);
      const last = video(4, false, PART_PAYLOAD);
      const later = encodeParts(last, 4);
      a.push(older[0]!, 0);
      a.push(encodeParts(video(1), 1)[0]!, 10);
      a.push(encodeParts(newer, 3)[0]!, 20);
      a.push(later[0]!, 30);
      a.push(recovery[0]!, 40);
      assert.equal(out.length, 0, 'the key frame is still missing a piece');
      a.push(recovery[1]!, completeAt);
      assert.deepEqual(out, [key, newer]);
      assert.deepEqual(lost, [], 'the key frame is already the recovery, even if the older gap has expired');
      a.push(later[1]!, completeAt + 10);
      a.push(older[1]!, completeAt + 20);
      a.push(encodeParts(video(1), 1)[0]!, completeAt + 30);
      a.push(recovery[1]!, completeAt + 40);
      a.tick(completeAt + 1000);
      assert.deepEqual(out, [key, newer, last]);
      assert.deepEqual(lost, []);
      assert.equal(a.lost, 0);
    }
  });

  it('only treats a whole VIDEO message with the key flag as recovery', () => {
    const key = video(2, true);
    for (const other of [video(1), encodeAudio(Uint8Array.of(1)), encodeSound(256, encodeAudio(Uint8Array.of(1))), encodePong(1, 2), key.subarray(0, 3)]) {
      const a = new PartAssembler();
      const out: Uint8Array[] = [];
      let lost = 0;
      a.onMessage = (m) => out.push(m);
      a.onLost = (n) => (lost += n);
      a.push(encodeParts(other, 1)[0]!, 0);
      assert.deepEqual(out, [], 'a non-key message still waits for the missing picture');
      a.push(encodeParts(key, 2)[0]!, 1);
      assert.deepEqual(out, [key]);
      a.tick(1000);
      assert.equal(lost, 0);
    }
  });

  it('waits only the sender lifetime plus a delivery margin, starting when a gap is first seen even at time zero', () => {
    const deadline = RTC_VIDEO_LIFETIME_MS + 50;
    for (const hasPiece of [false, true]) {
      const a = new PartAssembler();
      const out: Uint8Array[] = [];
      let lost = 0;
      a.onMessage = (m) => out.push(m);
      a.onLost = (n) => (lost += n);
      const missing = encodeParts(video(0, false, PART_PAYLOAD), 0);
      const next = video(1);
      if (hasPiece) a.push(missing[0]!, 0);
      a.push(encodeParts(next, 1)[0]!, hasPiece ? 100 : 0);
      a.tick(deadline - 1);
      assert.deepEqual(out, [], 'the sender may still have a copy in flight');
      a.tick(deadline);
      assert.deepEqual(out, [next]);
      assert.equal(lost, 1);
      assert.equal(a.lost, 1);
      for (const part of missing) a.push(part, deadline + 1);
      assert.deepEqual(out, [next], 'late pieces cannot bring back a picture that was given up');
    }
  });

  it('bounds the number of incomplete and held complete messages by dropping the oldest picture', () => {
    const a = new PartAssembler(10_000);
    const out: Uint8Array[] = [];
    const lost: number[] = [];
    a.onMessage = (m) => out.push(m);
    a.onLost = (n) => lost.push(n);
    const older = encodeParts(message(0, 2), 0, 1);
    const held = message(1, 2);
    a.push(encodeParts(held, 1)[0]!, 0);
    a.push(older[0]!, 1);
    for (let n = 2; n < 64; n++) a.push(encodeParts(message(n, 2), n, 1)[0]!, 1);
    assert.deepEqual(lost, [], '64 messages still fit');
    a.push(encodeParts(message(64, 2), 64, 1)[0]!, 1);
    assert.deepEqual(lost, [1]);
    assert.deepEqual(out, [held], 'the oldest picture is dropped even though a later one arrived first');
    a.push(older[1]!, 2);
    const next = message(2, 2);
    a.push(encodeParts(next, 2, 1)[1]!, 2);
    assert.deepEqual(out, [held, next]);
  });

  it('bounds retained bytes across incomplete and held complete messages, even before their timeout', () => {
    const a = new PartAssembler(10_000);
    const out: Uint8Array[] = [];
    const lost: number[] = [];
    a.onMessage = (m) => out.push(m);
    a.onLost = (n) => lost.push(n);
    const messages = Array.from({ length: 5 }, (_, n) => new Uint8Array(2 * 1024 * 1024).fill(n));
    const parts = messages.map((m, n) => encodeParts(m, n));
    for (let n = 0; n < parts.length; n++) {
      const received = n === 1 ? parts[n]! : parts[n]!.slice(0, -1);
      for (const part of received) a.push(part, 1);
      if (n === 3) assert.deepEqual(lost, [], 'less than 8 MiB still fits');
    }
    assert.deepEqual(lost, [1]);
    assert.deepEqual(out, [messages[1]], 'the oldest partial picture is dropped and the next whole one is released');
    a.push(parts[0]!.at(-1)!, 2);
    a.push(parts[2]!.at(-1)!, 2);
    assert.deepEqual(out, [messages[1], messages[2]]);
    assert.deepEqual(lost, [1], 'released bytes no longer use the budget');
  });

  it('also limits a run in which no picture ever becomes whole', () => {
    const a = new PartAssembler();
    const out: Uint8Array[] = [];
    const lost: number[] = [];
    a.onMessage = (m) => out.push(m);
    a.onLost = (n) => lost.push(n);
    for (let n = 0; n <= 64; n++) a.push(encodeParts(message(n, 2), n, 1)[0]!, 1);
    assert.deepEqual(lost, [1]);
    a.push(encodeParts(message(0, 2), 0, 1)[1]!, 2);
    assert.deepEqual(out, []);
    const next = message(1, 2);
    a.push(encodeParts(next, 1, 1)[1]!, 2);
    assert.deepEqual(out, [next]);
  });
});

describe('the fingerprint check is the browser certificate itself', () => {
  it('hashes the DER, as RFC 8122 says', () => {
    const c = makeCertificate();
    assert.equal(createHash('sha256').update(c.der).digest('hex').toUpperCase(), c.fingerprint.replaceAll(':', ''));
  });
});
