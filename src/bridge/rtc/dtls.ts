// SPDX-License-Identifier: AGPL-3.0-only
//
// The server side of DTLS 1.2 (RFC 6347 over RFC 5246), only as far as WebRTC needs it: one cipher suite
// (TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256), P-256, the extended master secret (RFC 7627), and both certificates
// checked against the fingerprints of the offer and answer (RFC 8122) instead of against anybody who signed them.
//
// The browser is the DTLS client (the answer says a=setup:passive). The flights:
//   client 1: ClientHello                         (no HelloVerifyRequest: it is optional, and the ICE check before
//   server 2: ServerHello, Certificate,            this already proved the address with our password)
//             ServerKeyExchange, CertificateRequest, ServerHelloDone
//   client 3: Certificate, ClientKeyExchange, CertificateVerify, ChangeCipherSpec, Finished
//   server 4: ChangeCipherSpec, Finished
// The client keeps the timers: when a flight of ours is lost it sends its last flight again, and we answer that with
// ours again. So this side needs no timer at all.

import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, randomBytes, sign, timingSafeEqual, verify, X509Certificate } from 'node:crypto';

import { fingerprintOf, type DtlsCertificate } from './cert.ts';

const CT = { CCS: 20, ALERT: 21, HANDSHAKE: 22, DATA: 23 } as const;
const HS = { CLIENT_HELLO: 1, SERVER_HELLO: 2, CERTIFICATE: 11, SERVER_KEY_EXCHANGE: 12, CERTIFICATE_REQUEST: 13, SERVER_HELLO_DONE: 14, CERTIFICATE_VERIFY: 15, CLIENT_KEY_EXCHANGE: 16, FINISHED: 20 } as const;
const DTLS12 = 0xfefd;
const SUITE = 0xc02b; // TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
const SECP256R1 = 23;
const ECDSA_SHA256 = 0x0403;
const EXT = { EC_POINT_FORMATS: 0x000b, USE_SRTP: 0x000e, EMS: 0x0017, RENEGOTIATION_INFO: 0xff01 } as const;
// The SRTP profiles a browser offers. Only data channels are used here, but answering one keeps a client that expects it happy.
const SRTP_PROFILES = [0x0007, 0x0001];
/** Largest datagram written: below the 1280 bytes that every IPv6 path (and a tailnet) carries. */
const MAX_DATAGRAM = 1200;

/** TLS 1.2's PRF with SHA-256 (RFC 5246 section 5). */
export function prf(secret: Buffer, label: string, seed: Buffer, length: number): Buffer {
  const fullSeed = Buffer.concat([Buffer.from(label, 'ascii'), seed]);
  const out: Buffer[] = [];
  let a = fullSeed;
  let total = 0;
  while (total < length) {
    a = createHmac('sha256', secret).update(a).digest();
    const block = createHmac('sha256', secret).update(Buffer.concat([a, fullSeed])).digest();
    out.push(block);
    total += block.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

const u8 = (n: number): Buffer => Buffer.from([n & 0xff]);
const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
};
const u24 = (n: number): Buffer => Buffer.from([(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
const u48 = (n: number): Buffer => {
  const b = Buffer.alloc(6);
  b.writeUIntBE(n, 0, 6);
  return b;
};
const vec8 = (b: Buffer): Buffer => Buffer.concat([u8(b.length), b]);
const vec16 = (b: Buffer): Buffer => Buffer.concat([u16(b.length), b]);
const vec24 = (b: Buffer): Buffer => Buffer.concat([u24(b.length), b]);

interface ClientHello {
  random: Buffer;
  suites: number[];
  groups: number[];
  ems: boolean;
  renegotiation: boolean;
  srtp: number[];
}

/** Read a ClientHello body (RFC 5246 7.4.1.2 with the DTLS cookie). Null when it is not one. */
export function parseClientHello(b: Buffer): ClientHello | null {
  try {
    let at = 2; // client_version
    const random = b.subarray(at, at + 32);
    at += 32;
    at += 1 + b[at]!; // session_id
    at += 1 + b[at]!; // cookie
    const suitesLen = b.readUInt16BE(at);
    const suites: number[] = [];
    for (let i = 0; i < suitesLen; i += 2) suites.push(b.readUInt16BE(at + 2 + i));
    at += 2 + suitesLen;
    at += 1 + b[at]!; // compression methods
    const hello: ClientHello = { random: Buffer.from(random), suites, groups: [], ems: false, renegotiation: suites.includes(0x00ff), srtp: [] };
    if (at + 2 > b.length) return hello;
    const end = at + 2 + b.readUInt16BE(at);
    at += 2;
    while (at + 4 <= end) {
      const type = b.readUInt16BE(at);
      const len = b.readUInt16BE(at + 2);
      const v = b.subarray(at + 4, at + 4 + len);
      if (type === 0x000a) for (let i = 2; i + 1 < v.length; i += 2) hello.groups.push(v.readUInt16BE(i));
      else if (type === EXT.EMS) hello.ems = true;
      else if (type === EXT.RENEGOTIATION_INFO) hello.renegotiation = true;
      else if (type === EXT.USE_SRTP) for (let i = 2; i + 1 < 2 + v.readUInt16BE(0); i += 2) hello.srtp.push(v.readUInt16BE(i));
      at += 4 + len;
    }
    return random.length === 32 ? hello : null;
  } catch {
    return null;
  }
}

interface Partial {
  type: number;
  length: number;
  body: Buffer;
  have: Uint8Array;
  got: number;
}

export interface DtlsServerOptions {
  cert: DtlsCertificate;
  /** What the client's certificate must hash to (SHA-256, "AB:CD:..."), from the offer. */
  remoteFingerprint: string;
  send(datagram: Buffer): void;
  onConnected(): void;
  onData(data: Buffer): void;
  onClose(reason: string): void;
}

type State = 'hello' | 'keys' | 'connected' | 'closed';

export class DtlsServer {
  #o: DtlsServerOptions;
  #state: State = 'hello';
  #serverRandom = randomBytes(32);
  #clientRandom = Buffer.alloc(0);
  #ecdh = createECDH('prime256v1');
  #ems = false;
  /** The handshake messages so far, each as it is hashed (12-byte header as one fragment, then the body). */
  #transcript: Buffer[] = [];
  #nextRecvSeq = 0;
  #nextSendSeq = 0;
  #partial = new Map<number, Partial>();
  #epoch0Seq = 0;
  #epoch1Seq = 0;
  #flight2: Buffer[] = [];
  #flight4: Buffer[] = [];
  #clientCert: X509Certificate | null = null;
  #keys: { clientKey: Buffer; serverKey: Buffer; clientIv: Buffer; serverIv: Buffer } | null = null;
  #master = Buffer.alloc(0);
  /** Epoch 1 records that came before the keys to read them (a datagram overtaking another). */
  #early: Array<{ type: number; epoch: number; seq: Buffer; body: Buffer }> = [];
  #lastResendAt = 0;

  constructor(o: DtlsServerOptions) {
    this.#o = o;
    this.#ecdh.generateKeys();
  }

  get connected(): boolean {
    return this.#state === 'connected';
  }

  receive(datagram: Buffer): void {
    let at = 0;
    while (at + 13 <= datagram.length && this.#state !== 'closed') {
      const type = datagram[at]!;
      const epoch = datagram.readUInt16BE(at + 3);
      const seq = datagram.subarray(at + 3, at + 11); // epoch and sequence number together, as the AEAD wants them
      const len = datagram.readUInt16BE(at + 11);
      const body = datagram.subarray(at + 13, at + 13 + len);
      at += 13 + len;
      if (body.length !== len) return;
      this.#record(type, epoch, Buffer.from(seq), Buffer.from(body));
    }
  }

  /** Application data (SCTP), encrypted. Dropped until the handshake is done. */
  sendData(data: Buffer): void {
    if (this.#state !== 'connected') return;
    this.#o.send(this.#encrypt(CT.DATA, data));
  }

  close(): void {
    if (this.#state === 'connected') this.#o.send(this.#encrypt(CT.ALERT, Buffer.from([1, 0]))); // close_notify
    this.#finish('closed here');
  }

  #finish(reason: string): void {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#o.onClose(reason);
  }

  #record(type: number, epoch: number, seq: Buffer, body: Buffer): void {
    if (epoch === 1) {
      if (!this.#keys) {
        if (this.#early.length < 16) this.#early.push({ type, epoch, seq, body });
        return;
      }
      const plain = this.#decrypt(type, seq, body);
      if (!plain) return; // forged or damaged: a datagram is simply ignored, as RFC 6347 4.1.2.7 allows
      if (type === CT.DATA) {
        if (this.#state === 'connected') this.#o.onData(plain);
      } else if (type === CT.HANDSHAKE) this.#handshake(plain, 1);
      else if (type === CT.ALERT) this.#alert(plain);
      return;
    }
    if (epoch !== 0) return;
    if (type === CT.HANDSHAKE) this.#handshake(body, 0);
    else if (type === CT.ALERT) this.#alert(body);
    if (this.#keys && this.#early.length) this.#flushEarly();
    // ChangeCipherSpec carries nothing to act on: the Finished that follows it is read with the new keys.
  }

  #alert(b: Buffer): void {
    if (b.length >= 2 && (b[0] === 2 || b[1] === 0)) this.#finish(b[1] === 0 ? 'closed by the browser' : `alert ${b[1]}`);
  }

  #handshake(b: Buffer, epoch: number): void {
    let at = 0;
    while (at + 12 <= b.length) {
      const type = b[at]!;
      const length = b.readUIntBE(at + 1, 3);
      const msgSeq = b.readUInt16BE(at + 4);
      const fragOffset = b.readUIntBE(at + 6, 3);
      const fragLength = b.readUIntBE(at + 9, 3);
      const frag = b.subarray(at + 12, at + 12 + fragLength);
      at += 12 + fragLength;
      if (frag.length !== fragLength || fragOffset + fragLength > length || length > 65536) return;
      if (msgSeq < this.#nextRecvSeq) {
        this.#retransmit(msgSeq);
        continue;
      }
      if (msgSeq > this.#nextRecvSeq + 8) continue;
      // Only the Finished may come in epoch 1, and it must.
      if ((epoch === 1) !== (type === HS.FINISHED)) continue;
      let p = this.#partial.get(msgSeq);
      if (!p) {
        p = { type, length, body: Buffer.alloc(length), have: new Uint8Array(length), got: 0 };
        this.#partial.set(msgSeq, p);
      }
      if (p.type !== type || p.length !== length) continue;
      frag.copy(p.body, fragOffset);
      for (let i = fragOffset; i < fragOffset + fragLength; i++) {
        if (!p.have[i]) {
          p.have[i] = 1;
          p.got++;
        }
      }
    }
    // Messages are handled in order, each once it is whole.
    for (;;) {
      const p = this.#partial.get(this.#nextRecvSeq);
      if (!p || p.got !== p.length) break;
      this.#partial.delete(this.#nextRecvSeq);
      const seq = this.#nextRecvSeq++;
      try {
        this.#message(p.type, seq, p.body);
      } catch (e) {
        this.#fail(String((e as Error).message ?? e));
        return;
      }
      if (this.#state === 'closed') return;
    }
  }

  /** The browser sent an earlier message again: our answer to it was lost, so send that answer again. */
  #retransmit(msgSeq: number): void {
    const now = Date.now();
    if (now - this.#lastResendAt < 50) return; // once per flight that arrives, not once per message in it
    this.#lastResendAt = now;
    if (msgSeq === 0 && this.#flight2.length) for (const d of this.#flight2) this.#o.send(d);
    else if (msgSeq > 0 && this.#flight4.length) for (const d of this.#flight4) this.#o.send(d);
  }

  #fail(reason: string): void {
    if (this.#state !== 'closed') this.#o.send(this.#plainRecord(CT.ALERT, Buffer.from([2, 40]))); // handshake_failure
    this.#finish(reason);
  }

  #hashed(type: number, seq: number, body: Buffer): Buffer {
    const header = Buffer.concat([u8(type), u24(body.length), u16(seq), u24(0), u24(body.length)]);
    const whole = Buffer.concat([header, body]);
    this.#transcript.push(whole);
    return whole;
  }

  #transcriptHash(): Buffer {
    const h = createHash('sha256');
    for (const m of this.#transcript) h.update(m);
    return h.digest();
  }

  #message(type: number, seq: number, body: Buffer): void {
    if (this.#state === 'hello') {
      if (type !== HS.CLIENT_HELLO) throw new Error('expected ClientHello');
      const hello = parseClientHello(body);
      if (!hello) throw new Error('bad ClientHello');
      if (!hello.suites.includes(SUITE)) throw new Error('the browser offers no ECDHE-ECDSA-AES128-GCM');
      if (hello.groups.length && !hello.groups.includes(SECP256R1)) throw new Error('the browser offers no P-256');
      this.#clientRandom = hello.random;
      this.#ems = hello.ems;
      this.#hashed(type, seq, body);
      this.#sendFlight2(hello);
      this.#state = 'keys';
      return;
    }
    if (this.#state !== 'keys') return;
    if (type === HS.CERTIFICATE) {
      const total = body.readUIntBE(0, 3);
      if (total < 3) throw new Error('the browser sent no certificate');
      const der = body.subarray(6, 6 + body.readUIntBE(3, 3));
      if (fingerprintOf(Buffer.from(der)).toUpperCase() !== this.#o.remoteFingerprint.toUpperCase()) throw new Error('the browser certificate does not match the offer');
      this.#clientCert = new X509Certificate(der);
      this.#hashed(type, seq, body);
    } else if (type === HS.CLIENT_KEY_EXCHANGE) {
      if (!this.#clientCert) throw new Error('key exchange before a certificate');
      const point = body.subarray(1, 1 + body[0]!);
      const pms = this.#ecdh.computeSecret(point);
      this.#hashed(type, seq, body);
      this.#master = this.#ems
        ? prf(pms, 'extended master secret', this.#transcriptHash(), 48)
        : prf(pms, 'master secret', Buffer.concat([this.#clientRandom, this.#serverRandom]), 48);
      const block = prf(this.#master, 'key expansion', Buffer.concat([this.#serverRandom, this.#clientRandom]), 40);
      this.#keys = { clientKey: block.subarray(0, 16), serverKey: block.subarray(16, 32), clientIv: block.subarray(32, 36), serverIv: block.subarray(36, 40) };
    } else if (type === HS.CERTIFICATE_VERIFY) {
      if (!this.#clientCert || !this.#keys) throw new Error('certificate verify out of order');
      const alg = body.readUInt16BE(0);
      const sig = body.subarray(4, 4 + body.readUInt16BE(2));
      if (alg !== ECDSA_SHA256) throw new Error(`unexpected signature algorithm ${alg.toString(16)}`);
      if (!verify('sha256', Buffer.concat(this.#transcript), this.#clientCert.publicKey, sig)) throw new Error('the browser signature does not verify');
      this.#hashed(type, seq, body);
    } else if (type === HS.FINISHED) {
      if (!this.#keys || this.#transcript.length < 9) throw new Error('finished out of order');
      const expected = prf(this.#master, 'client finished', this.#transcriptHash(), 12);
      if (body.length !== 12 || !timingSafeEqual(body, expected)) throw new Error('the browser Finished does not match');
      this.#hashed(type, seq, body);
      const verifyData = prf(this.#master, 'server finished', this.#transcriptHash(), 12);
      const finished = this.#hashed(HS.FINISHED, this.#nextSendSeq++, verifyData);
      this.#flight4 = [Buffer.concat([this.#plainRecord(CT.CCS, Buffer.from([1])), this.#encrypt(CT.HANDSHAKE, finished)])];
      for (const d of this.#flight4) this.#o.send(d);
      this.#state = 'connected';
      this.#o.onConnected();
    }
  }

  #sendFlight2(hello: ClientHello): void {
    const ext: Buffer[] = [];
    if (hello.renegotiation) ext.push(u16(EXT.RENEGOTIATION_INFO), vec16(vec8(Buffer.alloc(0))));
    if (hello.ems) ext.push(u16(EXT.EMS), u16(0));
    ext.push(u16(EXT.EC_POINT_FORMATS), vec16(vec8(Buffer.from([0]))));
    const srtp = SRTP_PROFILES.find((p) => hello.srtp.includes(p));
    if (srtp !== undefined) ext.push(u16(EXT.USE_SRTP), vec16(Buffer.concat([vec16(u16(srtp)), u8(0)])));
    const serverHello = Buffer.concat([u16(DTLS12), this.#serverRandom, vec8(Buffer.alloc(0)), u16(SUITE), u8(0), vec16(Buffer.concat(ext))]);
    const certificate = vec24(vec24(this.#o.cert.der));
    const params = Buffer.concat([u8(3), u16(SECP256R1), vec8(this.#ecdh.getPublicKey())]);
    const signature = sign('sha256', Buffer.concat([this.#clientRandom, this.#serverRandom, params]), this.#o.cert.key);
    const keyExchange = Buffer.concat([params, u16(ECDSA_SHA256), vec16(signature)]);
    const certRequest = Buffer.concat([vec8(Buffer.from([64])), vec16(u16(ECDSA_SHA256)), vec16(Buffer.alloc(0))]); // ecdsa_sign
    const records = [
      [HS.SERVER_HELLO, serverHello],
      [HS.CERTIFICATE, certificate],
      [HS.SERVER_KEY_EXCHANGE, keyExchange],
      [HS.CERTIFICATE_REQUEST, certRequest],
      [HS.SERVER_HELLO_DONE, Buffer.alloc(0)],
    ].map(([type, body]) => this.#plainRecord(CT.HANDSHAKE, this.#hashed(type as number, this.#nextSendSeq++, body as Buffer)));
    // As few datagrams as fit (a record is never split; ours are all far below the limit).
    const datagrams: Buffer[] = [];
    let current: Buffer[] = [];
    let size = 0;
    for (const r of records) {
      if (size + r.length > MAX_DATAGRAM && current.length) {
        datagrams.push(Buffer.concat(current));
        current = [];
        size = 0;
      }
      current.push(r);
      size += r.length;
    }
    if (current.length) datagrams.push(Buffer.concat(current));
    this.#flight2 = datagrams;
    for (const d of datagrams) this.#o.send(d);
  }

  #plainRecord(type: number, body: Buffer): Buffer {
    return Buffer.concat([u8(type), u16(DTLS12), u16(0), u48(this.#epoch0Seq++), u16(body.length), body]);
  }

  #encrypt(type: number, plain: Buffer): Buffer {
    const keys = this.#keys!;
    const seq = Buffer.concat([u16(1), u48(this.#epoch1Seq++)]);
    const nonce = Buffer.concat([keys.serverIv, seq]);
    const cipher = createCipheriv('aes-128-gcm', keys.serverKey, nonce);
    cipher.setAAD(Buffer.concat([seq, u8(type), u16(DTLS12), u16(plain.length)]));
    const body = Buffer.concat([seq, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return Buffer.concat([u8(type), u16(DTLS12), seq, u16(body.length), body]);
  }

  #decrypt(type: number, seq: Buffer, body: Buffer): Buffer | null {
    if (body.length < 24) return null;
    const keys = this.#keys!;
    try {
      const decipher = createDecipheriv('aes-128-gcm', keys.clientKey, Buffer.concat([keys.clientIv, body.subarray(0, 8)]));
      decipher.setAAD(Buffer.concat([seq, u8(type), u16(DTLS12), u16(body.length - 24)]));
      decipher.setAuthTag(body.subarray(body.length - 16));
      return Buffer.concat([decipher.update(body.subarray(8, body.length - 16)), decipher.final()]);
    } catch {
      return null;
    }
  }

  /** Once the keys exist, read what came too early. */
  #flushEarly(): void {
    const early = this.#early.splice(0);
    for (const r of early) this.#record(r.type, r.epoch, r.seq, r.body);
  }
}
