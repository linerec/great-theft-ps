// SPDX-License-Identifier: AGPL-3.0-only
//
// One WebRTC data channel to one browser, without any library: ICE-lite (stun.ts), DTLS 1.2 (dtls.ts) and SCTP
// (sctp.ts) on one UDP socket.
//
// How it is set up. The page, already logged in over the WebSocket, makes an RTCPeerConnection with one channel agreed in
// advance (negotiated, id 0, unordered, no retransmits of its own) and sends its offer over the WebSocket. This side
// answers with a fresh ICE user name and password, the fingerprint of a fresh certificate, and its own addresses
// (host candidates only: the page and the console are in the same home or the same tailnet). The browser checks the
// addresses with STUN, starts DTLS as the client and SCTP over it; this side only ever answers. Everything that comes
// to the socket without our ICE password, or with another certificate than the offer's, is ignored.
//
// Datagrams on the socket are told apart by their first byte (RFC 7983): 0-3 STUN, 20-63 DTLS.

import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';

import { makeCertificate } from './cert.ts';
import { DtlsServer } from './dtls.ts';
import { SctpAssociation, type SctpStats } from './sctp.ts';
import { bindingSuccess, isStun, readCheck } from './stun.ts';

export interface RtcOffer {
  ufrag: string;
  pwd: string;
  fingerprint: string;
  mid: string;
}

/** What an answer needs from a browser's offer, or null when it has no data channel section or no DTLS fingerprint. */
export function parseOffer(sdp: string): RtcOffer | null {
  if (typeof sdp !== 'string' || sdp.length > 20_000) return null;
  const lines = sdp.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('m=application '));
  if (start < 0 || !/UDP\/DTLS\/SCTP/.test(lines[start]!)) return null;
  const session = lines.slice(0, start);
  const media = lines.slice(start + 1, (() => {
    const next = lines.findIndex((l, i) => i > start && l.startsWith('m='));
    return next < 0 ? lines.length : next;
  })());
  const value = (key: string): string | undefined => {
    const find = (ls: string[]): string | undefined => ls.find((l) => l.startsWith(`a=${key}:`))?.slice(key.length + 3).trim();
    return find(media) ?? find(session);
  };
  const ufrag = value('ice-ufrag');
  const pwd = value('ice-pwd');
  const fp = value('fingerprint');
  const mid = value('mid') ?? '0';
  if (!ufrag || !pwd || !fp) return null;
  const [alg, hex] = fp.split(/\s+/);
  if (alg?.toLowerCase() !== 'sha-256' || !/^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(hex ?? '')) return null;
  if (!/^[A-Za-z0-9+/]{1,256}$/.test(ufrag) || !/^[A-Za-z0-9+/]{1,256}$/.test(pwd) || !/^[A-Za-z0-9_\-.]{1,32}$/.test(mid)) return null;
  return { ufrag, pwd, fingerprint: hex!.toUpperCase(), mid };
}

export function buildAnswer(a: { ufrag: string; pwd: string; fingerprint: string; mid: string; port: number; addresses: string[] }): string {
  const lines = [
    'v=0',
    `o=- ${BigInt(`0x${randomBytes(7).toString('hex')}`)} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    `a=group:BUNDLE ${a.mid}`,
    'a=ice-lite',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=mid:${a.mid}`,
    `a=ice-ufrag:${a.ufrag}`,
    `a=ice-pwd:${a.pwd}`,
    `a=fingerprint:sha-256 ${a.fingerprint}`,
    'a=setup:passive',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    ...a.addresses.map((ip, i) => `a=candidate:${i + 1} 1 udp ${2130706431 - i} ${ip} ${a.port} typ host`),
    'a=end-of-candidates',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

export interface RtcPeerOptions {
  offer: string;
  /** This computer's addresses that the browser may reach, best first. */
  addresses: string[];
  /** Where the socket listens: an address, or 0.0.0.0 for all. */
  bindHost: string;
  /** Preferred UDP port; any free one when it is taken. */
  port?: number;
  log?: (line: string) => void;
  /** For trying the recovery at a desk: the share of outgoing datagrams (after the handshake) that is thrown away. */
  dropOutgoing?: number;
}

const CONSENT_MS = 30_000;
// Consent and channel silence only age after traffic arrives, so an abandoned offer needs its own deadline.
const HANDSHAKE_MS = 10_000;
/**
 * Once open, the page sends a ping every second over the channel (and pads while it plays). When nothing has
 * come for this long the way is gone (another Wi-Fi, a sleeping laptop), and the bridge goes back to the WebSocket
 * instead of sending the picture into the void until the browser's own consent check gives up half a minute later.
 * Not shorter: a hidden tab may run its timers only once a second.
 */
const QUIET_MS = 4000;

export class RtcPeer {
  onOpen: () => void = () => {};
  onMessage: (data: Buffer) => void = () => {};
  onClose: (reason: string) => void = () => {};
  readonly answer: string;
  readonly port: number;

  #socket: dgram.Socket;
  #ufrag = randomBytes(4).toString('hex');
  #pwd = randomBytes(16).toString('hex');
  #checked = new Map<string, number>(); // "address:port" -> last valid check
  #remote: { address: string; port: number } | null = null;
  #dtls: DtlsServer;
  #sctp: SctpAssociation;
  #timer: ReturnType<typeof setInterval>;
  #closed = false;
  #log: (line: string) => void;
  #dropOutgoing: number;
  #lastHeardAt = 0;
  #startedAt = Date.now();

  private constructor(socket: dgram.Socket, offer: RtcOffer, o: RtcPeerOptions) {
    this.#socket = socket;
    this.#log = o.log ?? (() => {});
    this.#dropOutgoing = o.dropOutgoing ?? 0;
    this.port = socket.address().port;
    const cert = makeCertificate();
    this.answer = buildAnswer({ ufrag: this.#ufrag, pwd: this.#pwd, fingerprint: cert.fingerprint, mid: offer.mid, port: this.port, addresses: o.addresses });
    this.#sctp = new SctpAssociation({
      send: (p) => this.#dtls.sendData(p),
      onOpen: () => {
        this.#log(`rtc: data channel open (${this.#remote?.address ?? '?'})`);
        this.onOpen();
      },
      onMessage: (_stream, _ppid, data) => {
        this.#lastHeardAt = Date.now();
        this.onMessage(data);
      },
      onClose: (reason) => this.#end(`sctp: ${reason}`),
    });
    this.#dtls = new DtlsServer({
      cert,
      remoteFingerprint: offer.fingerprint,
      send: (d) => this.#sendRaw(d),
      onConnected: () => this.#log('rtc: dtls connected'),
      onData: (d) => this.#sctp.receive(d),
      onClose: (reason) => this.#end(`dtls: ${reason}`),
    });
    socket.on('message', (msg, rinfo) => this.#datagram(msg, rinfo));
    socket.on('error', (e) => this.#end(`socket: ${e.message}`));
    this.#timer = setInterval(() => {
      if (!this.#dtls.connected && Date.now() - this.#startedAt >= HANDSHAKE_MS) return this.#end('handshake timed out');
      this.#sctp.tick();
      const last = Math.max(0, ...this.#checked.values());
      if (last > 0 && Date.now() - last > CONSENT_MS) this.#end('the browser stopped checking the path');
      if (this.#lastHeardAt > 0 && Date.now() - this.#lastHeardAt > QUIET_MS) this.#end('nothing from the browser for 4 s');
    }, 5);
  }

  /** Make the socket and the answer. Null when the offer cannot be answered. */
  static async start(o: RtcPeerOptions): Promise<RtcPeer | null> {
    const offer = parseOffer(o.offer);
    if (!offer || o.addresses.length === 0) return null;
    const socket = dgram.createSocket({ type: 'udp4', recvBufferSize: 1 << 20, sendBufferSize: 4 << 20 });
    const bind = (port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const fail = (): void => resolve(false);
        socket.once('error', fail);
        socket.bind(port, o.bindHost, () => {
          socket.off('error', fail);
          resolve(true);
        });
      });
    if (!(o.port && (await bind(o.port))) && !(await bind(0))) {
      socket.close();
      return null;
    }
    return new RtcPeer(socket, offer, o);
  }

  get open(): boolean {
    return this.#sctp.open;
  }

  get bufferedBytes(): number {
    return this.#sctp.bufferedBytes;
  }

  get stats(): SctpStats & { remote: string } {
    return { ...this.#sctp.stats, remote: this.#remote ? this.#remote.address : '' };
  }

  /** One message (see MAX_SCTP_MESSAGE) that may be sent again for `lifetimeMs` when lost. */
  send(data: Uint8Array, lifetimeMs: number): boolean {
    return this.#sctp.send(0, 53, data, lifetimeMs);
  }

  close(): void {
    if (this.#closed) return;
    this.#sctp.close();
    this.#dtls.close();
    this.#end('closed');
  }

  #end(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    try {
      this.#socket.close();
    } catch {
      /* already closed */
    }
    this.#log(`rtc: ended (${reason})`);
    this.onClose(reason);
  }

  #sendRaw(d: Buffer): void {
    if (this.#closed || !this.#remote) return;
    if (this.#dropOutgoing > 0 && this.#sctp.open && Math.random() < this.#dropOutgoing) return;
    this.#socket.send(d, this.#remote.port, this.#remote.address);
  }

  #datagram(msg: Buffer, r: dgram.RemoteInfo): void {
    if (this.#closed || msg.length === 0) return;
    const key = `${r.address}:${r.port}`;
    if (isStun(msg)) {
      const check = readCheck(msg, this.#ufrag, this.#pwd);
      if (!check) return;
      this.#checked.set(key, Date.now());
      if (check.useCandidate || !this.#remote) this.#remote = { address: r.address, port: r.port };
      this.#socket.send(bindingSuccess(check.transactionId, r.address, r.port, this.#pwd), r.port, r.address);
      return;
    }
    const first = msg[0]!;
    if (first >= 20 && first <= 63 && this.#checked.has(key)) {
      // DTLS goes back where it came from: the browser may pick another pair than the last one it checked.
      if (!this.#remote || this.#remote.address !== r.address || this.#remote.port !== r.port) this.#remote = { address: r.address, port: r.port };
      this.#dtls.receive(msg);
    }
  }
}
