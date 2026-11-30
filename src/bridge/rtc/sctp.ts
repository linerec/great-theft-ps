// SPDX-License-Identifier: AGPL-3.0-only
//
// SCTP over DTLS (RFC 8261), the transport of a WebRTC data channel, written for one purpose: moving a live picture
// to a browser so that a lost packet costs that packet and not everything behind it.
//
// What is here, and what is left out on purpose:
//  - The association is the answering side (the browser sends INIT) and keeps no state in its cookie (one browser
//    per association, the cookie is checked against memory).
//  - Every message is one DATA chunk, unordered (the U flag), so the browser hands each one over the moment it
//    arrives. The page cuts a frame into pieces itself (protocol.ts) and so knows which piece is missing.
//  - Each message has its own deadline (partial reliability, RFC 3758): a lost piece is sent again as soon as the
//    browser's SACK shows the gap (about one round trip on a home network) or after a short timeout, but only until
//    its deadline; then it is given up and FORWARD-TSN tells the browser not to wait for it. A piece of the picture
//    may be worth half a second; a packet of sound or a pong none.
//  - There is no congestion window. TCP (and SCTP's own congestion control) halve their rate after a loss and build
//    back slowly, which on a Wi-Fi hiccup turns a lost packet into a backlog of a second; the console already sends
//    at the rate the page asked for. What limits the sender is the browser's receive window and the bridge's own
//    rule for frames that pile up (server.ts asks for a key frame instead).
//  - Messages from the browser (pads, pings) are small and taken as they come; a fragmented one is not expected and
//    is dropped.

const CHUNK = { DATA: 0, INIT: 1, INIT_ACK: 2, SACK: 3, HEARTBEAT: 4, HEARTBEAT_ACK: 5, ABORT: 6, SHUTDOWN: 7, SHUTDOWN_ACK: 8, ERROR: 9, COOKIE_ECHO: 10, COOKIE_ACK: 11, SHUTDOWN_COMPLETE: 14, FORWARD_TSN: 192 } as const;
const PPID_DCEP = 50;
const OUR_WINDOW = 1 << 20;
/** The most a message may carry so that a packet stays below the datagram limit (12 common + 16 DATA header). */
export const MAX_SCTP_MESSAGE = 1120;

const CRC32C = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32c(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC32C[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** a - b in TSN space (serial arithmetic, RFC 1982): negative when a comes before b. */
const tsnDiff = (a: number, b: number): number => (a - b) | 0;
const nextTsn = (a: number, n = 1): number => (a + n) >>> 0;

interface Outgoing {
  tsn: number;
  chunk: Buffer;
  size: number;
  firstSentAt: number;
  lastSentAt: number;
  deadline: number;
  sends: number;
  /** In a gap block of a SACK: the browser has it, though not yet cumulatively. */
  acked: boolean;
  abandoned: boolean;
  /** The browser has said it got something after this one, so this one is probably lost. */
  reportedMissing: boolean;
}

export interface SctpStats {
  /** Messages kept until the browser's cumulative acknowledgement passes them (stays small when FORWARD-TSN works). */
  pending: number;
  sent: number;
  resent: number;
  givenUp: number;
  srttMs: number;
}

export interface SctpOptions {
  send(packet: Buffer): void;
  onOpen(): void;
  onMessage(stream: number, ppid: number, data: Buffer): void;
  onClose(reason: string): void;
  now?: () => number;
  random?: () => number;
}

export class SctpAssociation {
  #o: SctpOptions;
  #now: () => number;
  #state: 'listen' | 'open' | 'closed' = 'listen';
  #localPort = 5000;
  #remotePort = 5000;
  #localTag: number;
  #peerTag = 0;
  #cookie: Buffer;
  #initAck: Buffer | null = null;
  // Sending
  #nextTsn: number;
  #peerCum = 0;
  #out = new Map<number, Outgoing>();
  #outstandingBytes = 0;
  #peerWindow = OUR_WINDOW;
  #forwardTo: number | null = null;
  #forwardSentAt = 0;
  #srtt = 20;
  #rttvar = 10;
  // Receiving
  #recvCum = 0;
  #recvAbove = new Set<number>();
  readonly stats: SctpStats = { pending: 0, sent: 0, resent: 0, givenUp: 0, srttMs: 20 };

  constructor(o: SctpOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => performance.now());
    const rnd = o.random ?? Math.random;
    this.#localTag = (Math.floor(rnd() * 0xfffffffe) + 1) >>> 0;
    this.#nextTsn = Math.floor(rnd() * 0xffffffff) >>> 0;
    this.#peerCum = nextTsn(this.#nextTsn, -1);
    this.#cookie = Buffer.from(Array.from({ length: 16 }, () => Math.floor(rnd() * 256)));
  }

  get open(): boolean {
    return this.#state === 'open';
  }

  /** Bytes sent and neither acknowledged nor given up. */
  get bufferedBytes(): number {
    return this.#outstandingBytes;
  }

  get roundTripMs(): number {
    return this.#srtt;
  }

  /**
   * Send one message (at most MAX_SCTP_MESSAGE bytes), unordered. `lifetimeMs`: how long a lost copy may be sent
   * again (0: never). False when it was not sent: not open yet, too big, or the browser's window is full.
   */
  send(stream: number, ppid: number, data: Uint8Array, lifetimeMs: number): boolean {
    if (this.#state !== 'open' || data.length > MAX_SCTP_MESSAGE || data.length === 0) return false;
    if (this.#outstandingBytes + data.length > this.#peerWindow) return false;
    const tsn = this.#nextTsn;
    this.#nextTsn = nextTsn(tsn);
    // The length field says what is in the chunk; the chunk itself is padded to four bytes (RFC 9260 3.2), which a
    // browser insists on: an odd-sized message without it is thrown away.
    const chunk = Buffer.alloc((16 + data.length + 3) & ~3);
    chunk[0] = CHUNK.DATA;
    chunk[1] = 0x07; // unordered, beginning and end: a whole message in one chunk
    chunk.writeUInt16BE(16 + data.length, 2);
    chunk.writeUInt32BE(tsn, 4);
    chunk.writeUInt16BE(stream, 8);
    chunk.writeUInt16BE(0, 10); // stream sequence number: not used for unordered messages
    chunk.writeUInt32BE(ppid, 12);
    chunk.set(data, 16);
    const now = this.#now();
    this.#out.set(tsn, { tsn, chunk, size: data.length, firstSentAt: now, lastSentAt: now, deadline: now + lifetimeMs, sends: 1, acked: false, abandoned: false, reportedMissing: false });
    this.#outstandingBytes += data.length;
    this.stats.sent++;
    this.#packet([chunk]);
    return true;
  }

  /** Timers: resend what timed out, give up what is past its deadline. Call every few ms. */
  tick(): void {
    if (this.#state !== 'open') return;
    const now = this.#now();
    const rto = this.#rto();
    for (const c of this.#out.values()) {
      if (c.acked || c.abandoned) continue;
      if (now - c.lastSentAt >= rto * 2 ** Math.min(c.sends - 1, 4)) this.#lost(c, now);
    }
    this.#advance(now);
  }

  close(): void {
    if (this.#state === 'open') this.#packet([this.#chunk(CHUNK.ABORT, 0, Buffer.alloc(0))]);
    this.#finish('closed here');
  }

  receive(p: Buffer): void {
    if (this.#state === 'closed' || p.length < 12 + 4) return;
    const sum = p.readUInt32LE(8);
    const copy = Buffer.from(p);
    copy.writeUInt32LE(0, 8);
    if (crc32c(copy) !== sum) return;
    const tag = p.readUInt32BE(4);
    let at = 12;
    let sawData = false;
    while (at + 4 <= p.length) {
      const type = p[at]!;
      const flags = p[at + 1]!;
      const len = p.readUInt16BE(at + 2);
      if (len < 4 || at + len > p.length) break;
      const value = p.subarray(at + 4, at + len);
      at += (len + 3) & ~3;
      if (type === CHUNK.INIT) {
        if (tag !== 0) return;
        this.#onInit(p, value);
        return; // INIT is alone in its packet
      }
      if (tag !== this.#localTag) return;
      switch (type) {
        case CHUNK.COOKIE_ECHO:
          if (!value.equals(this.#cookie)) return;
          this.#packet([this.#chunk(CHUNK.COOKIE_ACK, 0, Buffer.alloc(0))]);
          if (this.#state === 'listen') {
            this.#state = 'open';
            this.#o.onOpen();
          }
          break;
        case CHUNK.DATA:
          if (this.#state === 'open' && this.#onData(flags, value)) sawData = true;
          break;
        case CHUNK.SACK:
          this.#onSack(value);
          break;
        case CHUNK.FORWARD_TSN:
          if (value.length >= 4) this.#receivedUpTo(value.readUInt32BE(0));
          sawData = true;
          break;
        case CHUNK.HEARTBEAT:
          this.#packet([this.#chunk(CHUNK.HEARTBEAT_ACK, 0, Buffer.from(value))]);
          break;
        case CHUNK.ABORT:
          this.#finish('the browser ended the association');
          return;
        case CHUNK.SHUTDOWN:
          this.#packet([this.#chunk(CHUNK.SHUTDOWN_ACK, 0, Buffer.alloc(0))]);
          break;
        case CHUNK.SHUTDOWN_COMPLETE:
          this.#finish('shut down by the browser');
          return;
        default:
          // RFC 9260 3.2: the two high bits say whether an unknown chunk stops the packet.
          if ((type & 0x80) === 0) return;
      }
    }
    if (sawData) this.#sendSack();
  }

  #finish(reason: string): void {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#out.clear();
    this.#outstandingBytes = 0;
    this.#o.onClose(reason);
  }

  #rto(): number {
    return Math.min(250, Math.max(15, this.#srtt + 4 * this.#rttvar));
  }

  #onInit(p: Buffer, v: Buffer): void {
    if (v.length < 16) return;
    if (this.#state !== 'listen' && this.#initAck) {
      this.#o.send(this.#initAck); // our INIT-ACK was lost
      return;
    }
    this.#remotePort = p.readUInt16BE(0);
    this.#localPort = p.readUInt16BE(2);
    this.#peerTag = v.readUInt32BE(0);
    this.#peerWindow = v.readUInt32BE(4);
    const peerInitialTsn = v.readUInt32BE(12);
    this.#recvCum = nextTsn(peerInitialTsn, -1);
    const param = (type: number, value: Buffer): Buffer => {
      const out = Buffer.alloc(4 + ((value.length + 3) & ~3));
      out.writeUInt16BE(type, 0);
      out.writeUInt16BE(4 + value.length, 2);
      value.copy(out, 4);
      return out;
    };
    const fixed = Buffer.alloc(16);
    fixed.writeUInt32BE(this.#localTag, 0);
    fixed.writeUInt32BE(OUR_WINDOW, 4);
    fixed.writeUInt16BE(65535, 8);
    fixed.writeUInt16BE(65535, 10);
    fixed.writeUInt32BE(this.#nextTsn, 12);
    const body = Buffer.concat([
      fixed,
      param(7, this.#cookie), // State Cookie
      param(0x8008, Buffer.from([CHUNK.FORWARD_TSN])), // Supported Extensions: FORWARD-TSN
      param(0xc000, Buffer.alloc(0)), // Forward-TSN supported
    ]);
    this.#initAck = this.#build([this.#chunk(CHUNK.INIT_ACK, 0, body)], this.#peerTag);
    this.#o.send(this.#initAck);
  }

  /** True when the chunk was new (so a SACK is owed). */
  #onData(flags: number, v: Buffer): boolean {
    if (v.length < 12) return false;
    const tsn = v.readUInt32BE(0);
    if (tsnDiff(tsn, this.#recvCum) <= 0 || this.#recvAbove.has(tsn)) return true; // a copy: SACK again so the browser stops
    if (tsnDiff(tsn, this.#recvCum) > 65536) return false;
    this.#recvAbove.add(tsn);
    this.#receivedUpTo(this.#recvCum);
    if ((flags & 0x03) !== 0x03) return true; // a piece of a bigger message: not expected from the page
    const stream = v.readUInt16BE(4);
    const ppid = v.readUInt32BE(8);
    const data = Buffer.from(v.subarray(12));
    if (ppid === PPID_DCEP) {
      // A channel that was not agreed in advance opens with DATA_CHANNEL_OPEN; it is acknowledged on the same stream.
      if (data[0] === 0x03) this.send(stream, PPID_DCEP, Buffer.from([0x02]), 3000);
      return true;
    }
    this.#o.onMessage(stream, ppid, data);
    return true;
  }

  /** Everything up to `cum` has arrived or will not come (FORWARD-TSN); move past whatever follows in one piece. */
  #receivedUpTo(cum: number): void {
    if (tsnDiff(cum, this.#recvCum) > 0) this.#recvCum = cum;
    for (const t of this.#recvAbove) if (tsnDiff(t, this.#recvCum) <= 0) this.#recvAbove.delete(t);
    while (this.#recvAbove.delete(nextTsn(this.#recvCum))) this.#recvCum = nextTsn(this.#recvCum);
  }

  #sendSack(): void {
    const above = [...this.#recvAbove].map((t) => tsnDiff(t, this.#recvCum)).sort((a, b) => a - b);
    const gaps: Array<[number, number]> = [];
    for (const off of above) {
      const last = gaps[gaps.length - 1];
      if (last && off === last[1] + 1) last[1] = off;
      else if (gaps.length < 64) gaps.push([off, off]);
    }
    const v = Buffer.alloc(12 + gaps.length * 4);
    v.writeUInt32BE(this.#recvCum, 0);
    v.writeUInt32BE(OUR_WINDOW, 4);
    v.writeUInt16BE(gaps.length, 8);
    v.writeUInt16BE(0, 10);
    gaps.forEach(([s, e], i) => {
      v.writeUInt16BE(s, 12 + i * 4);
      v.writeUInt16BE(e, 14 + i * 4);
    });
    this.#packet([this.#chunk(CHUNK.SACK, 0, v)]);
  }

  #onSack(v: Buffer): void {
    if (v.length < 12) return;
    const now = this.#now();
    const cum = v.readUInt32BE(0);
    this.#peerWindow = v.readUInt32BE(4);
    const nGaps = v.readUInt16BE(8);
    if (tsnDiff(cum, this.#peerCum) > 0) {
      for (let t = nextTsn(this.#peerCum); tsnDiff(t, cum) <= 0; t = nextTsn(t)) {
        const c = this.#out.get(t);
        if (!c) continue;
        if (c.sends === 1 && !c.acked) this.#sampleRtt(now - c.firstSentAt); // Karn: only what was sent once
        this.#drop(c);
        this.#out.delete(t);
      }
      this.#peerCum = cum;
    }
    let highest = cum;
    for (let i = 0; i < nGaps && 12 + i * 4 + 4 <= v.length; i++) {
      const start = nextTsn(cum, v.readUInt16BE(12 + i * 4));
      const end = nextTsn(cum, v.readUInt16BE(14 + i * 4));
      for (let t = start; tsnDiff(t, end) <= 0; t = nextTsn(t)) {
        const c = this.#out.get(t);
        if (c && !c.acked) {
          if (c.sends === 1) this.#sampleRtt(now - c.firstSentAt);
          this.#drop(c);
          c.acked = true;
        }
      }
      if (tsnDiff(end, highest) > 0) highest = end;
    }
    // What is below the highest acknowledged and still missing was lost (a home network hardly reorders). Sent again
    // at once, but not twice within one round trip: the SACK that would show the copy arrived is not back yet.
    for (const c of this.#out.values()) {
      if (c.acked || c.abandoned || tsnDiff(c.tsn, highest) >= 0) continue;
      c.reportedMissing = true;
      // Past its deadline it is given up at once (a pong, a packet of sound); otherwise sent again.
      if (now > c.deadline || now - c.lastSentAt >= this.#srtt + 2) this.#lost(c, now);
    }
    if (this.#forwardTo !== null && tsnDiff(this.#peerCum, this.#forwardTo) >= 0) this.#forwardTo = null;
    this.stats.pending = this.#out.size;
    this.#advance(now);
  }

  #sampleRtt(ms: number): void {
    this.#rttvar = 0.75 * this.#rttvar + 0.25 * Math.abs(this.#srtt - ms);
    this.#srtt = 0.875 * this.#srtt + 0.125 * ms;
    this.stats.srttMs = Math.round(this.#srtt * 10) / 10;
  }

  /** No longer counted against the browser's window. */
  #drop(c: Outgoing): void {
    if (!c.acked && !c.abandoned) this.#outstandingBytes -= c.size;
  }

  #lost(c: Outgoing, now: number): void {
    if (now > c.deadline) {
      this.#drop(c);
      c.abandoned = true;
      this.stats.givenUp++;
      return;
    }
    c.lastSentAt = now;
    c.sends++;
    this.stats.resent++;
    this.#packet([c.chunk]);
  }

  /** Tell the browser to stop waiting for what was given up at the front (RFC 3758 3.5). */
  #advance(now: number): void {
    let point = this.#peerCum;
    for (;;) {
      const c = this.#out.get(nextTsn(point));
      if (!c || !(c.abandoned || c.acked)) break;
      point = nextTsn(point);
    }
    if (tsnDiff(point, this.#peerCum) <= 0) return;
    // Something given up lies before `point` (otherwise the SACK would already have moved past it).
    if (this.#forwardTo === null || tsnDiff(point, this.#forwardTo) > 0 || now - this.#forwardSentAt > this.#rto()) {
      const v = Buffer.alloc(4);
      v.writeUInt32BE(point, 0);
      this.#packet([this.#chunk(CHUNK.FORWARD_TSN, 0, v)]);
      this.#forwardTo = point;
      this.#forwardSentAt = now;
    }
  }

  #chunk(type: number, flags: number, value: Buffer): Buffer {
    const out = Buffer.alloc(4 + ((value.length + 3) & ~3));
    out[0] = type;
    out[1] = flags;
    out.writeUInt16BE(4 + value.length, 2);
    value.copy(out, 4);
    return out;
  }

  #build(chunks: Buffer[], tag: number): Buffer {
    const header = Buffer.alloc(12);
    header.writeUInt16BE(this.#localPort, 0);
    header.writeUInt16BE(this.#remotePort, 2);
    header.writeUInt32BE(tag, 4);
    const p = Buffer.concat([header, ...chunks]);
    p.writeUInt32LE(crc32c(p), 8);
    return p;
  }

  #packet(chunks: Buffer[]): void {
    this.#o.send(this.#build(chunks, this.#peerTag));
  }
}
