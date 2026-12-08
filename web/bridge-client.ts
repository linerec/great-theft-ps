// SPDX-License-Identifier: AGPL-3.0-only
//
// Browser side of the bridge connection: authentication, pad sending (only when something changed, plus a
// keepalive), ping/RTT, and input-to-picture latency where the source echoes the input sequence.
//
// Once the bridge is ready, the page also offers a WebRTC data channel (UDP; see src/bridge/rtc/peer.ts). When it
// opens, the picture, the sound, the pads and the pings go that way: a lost packet then costs that packet, where on
// the WebSocket (TCP) it holds back everything behind it until it is sent again. If the channel does not open within
// a few seconds, or closes, everything stays on (or goes back to) the WebSocket.

import { decodeAudio, decodePong, decodeRumble, decodeVideo, encodePad, encodePing, MSG, PartAssembler, SoundOrder, type VideoHeader } from '../src/bridge/protocol.ts';
import { getLang, t } from '../src/i18n/index.ts';
import type { VirtualPadState } from '../src/engine/types.ts';

export type BridgeState = 'idle' | 'connecting' | 'ready' | 'resuming' | 'closed';

const KEEPALIVE_MS = 100;
// A pad is the whole state, so one that waits behind others is worth nothing once a newer one exists. When this much
// of the page's own is already waiting to leave (a stalled line), no further pad is queued: only the newest is kept
// and sent when the queue has drained. A button pressed and let go meanwhile is still sent once as pressed.
const PAD_WS_BACKLOG_BYTES = 16 * 1024;
const PAD_DC_BACKLOG_BYTES = 4 * 64;
// A press that was kept for a button already let go stays pressed this long before the release may follow: sent
// 4 ms apart, a game may not see the press at all.
const PAD_TAP_HOLD_MS = 40;
// The data channel sends each datagram once (unordered, no retransmits): a lost pad change waited for the next change
// or the 100 ms keep-alive, so a quick press could vanish and a release could leave a button held for 100 ms. A change
// is therefore sent twice more, with the same sequence number (the bridge keeps only the first copy of a number), unless
// a newer state went out meanwhile. Not on the WebSocket, which loses nothing. 8 ms is past a burst loss of the Wi-Fi's
// own retries; 25 ms is past a short stall. Three pads a change stay far under the bridge's 2000 a second.
export const PAD_REPEAT_MS = [8, 25] as const;
const RTC_OPEN_MS = 5000;
/** Over an open channel something comes at least once a second (a pong, the picture); silence this long means it is gone. */
const RTC_QUIET_MS = 2500;
/** After the channel went, it is offered again this much later, a few times per connection. */
const RTC_RETRY_MS = 3000;
const RTC_TRIES = 4;
// Leave time for authentication before the bridge's eight-second grace period expires.
// The first try comes almost at once: on a real console a second of waiting was a second more without a picture (the key
// frame that follows takes about a second by itself), and a connection that only broke is usually back at once.
const RESUME_FIRST_MS = 150;
const RESUME_RETRY_MS = 1000;
const RESUME_WINDOW_MS = 6500;
const RESUME_TRIES = 5;

/** Whether this page tries the data channel: on, unless `?rtc=0` or the setting says no. */
export function rtcWanted(search = typeof location === 'undefined' ? '' : location.search): boolean {
  const q = new URLSearchParams(search).get('rtc');
  if (q !== null) return q !== '0' && q !== 'off';
  try {
    return localStorage.getItem('gtp.rtc') !== 'off';
  } catch {
    return true;
  }
}

/** The bridge's word on who holds the console, if it is well formed. */
export function readHolder(v: unknown): BridgeClient['holder'] {
  const h = v as { name?: unknown; since?: unknown; remainingSeconds?: unknown } | null;
  if (!h || typeof h !== 'object' || typeof h.since !== 'number') return null;
  return { name: typeof h.name === 'string' && h.name ? h.name : null, since: h.since, remainingSeconds: typeof h.remainingSeconds === 'number' ? h.remainingSeconds : null };
}

export class BridgeClient {
  state: BridgeState = 'idle';
  detail = '';
  rttMs = 0;
  /** Median time from sending a pad to seeing the first frame that reflects it. 0 = not measured. */
  inputLatencyMs = 0;
  fpsIn = 0;
  kbpsIn = 0;
  serverStats: Record<string, unknown> = {};
  link = '';
  /** Who had the console when the bridge said it was taken (see server.ts Holder), for the page to say whom to ask. */
  holder: { name: string | null; since: number; remainingSeconds: number | null } | null = null;
  /** How the picture comes: 'udp' (the data channel) or 'tcp' (the WebSocket). */
  transport: 'udp' | 'tcp' = 'tcp';
  /** Pictures given up over the data channel (a piece did not come in time). */
  get partsLost(): number {
    return this.#parts.lost;
  }

  onVideo: (header: VideoHeader, payload: Uint8Array) => void = () => {};
  /** The console's sound is Opus: the format, once, before the first frame. */
  onAudioInfo: (info: { channels: number; bits: number; rate: number; frameSize: number }) => void = () => {};
  /** One Opus frame, or (lost) news that a frame never came. */
  onAudio: (lost: boolean, payload: Uint8Array) => void = () => {};
  /** A picture did not come whole over the data channel: what follows cannot be decoded until the next key frame. */
  onVideoLost: () => void = () => {};
  /** The console set the pad's motors (strong, weak; 0..255 each; 0 0 stops them). */
  onRumble: (strong: number, weak: number) => void = () => {};
  onChange: () => void = () => {};

  #ws: WebSocket | null = null;
  #seq = 0;
  #sentAt = new Map<number, number>();
  #measuredSeq = 0;
  #latencies: number[] = [];
  #last = new Uint8Array(0);
  #pendingPad: Uint8Array | null = null;
  #pendingButtons = 0;
  #pendingL2 = 0;
  #pendingR2 = 0;
  #holdUntil = 0;
  #lastSendAt = 0;
  #frames = 0;
  #bytes = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #padTimer: ReturnType<typeof setInterval> | null = null;
  #repeatTimers = new Set<ReturnType<typeof setTimeout>>();
  #pc: RTCPeerConnection | null = null;
  #dc: RTCDataChannel | null = null;
  #rtcTimer: ReturnType<typeof setTimeout> | null = null;
  #partTimer: ReturnType<typeof setInterval> | null = null;
  #soundTimer: ReturnType<typeof setTimeout> | null = null;
  #parts = new PartAssembler();
  #sound = new SoundOrder();
  /** The newest frame handed to the player, so that one coming late the other way round is not decoded out of order. */
  #lastFrameId: number | null = null;
  #lastChannelAt = 0;
  #rtcTries = 0;
  #url = '';
  #hello: Record<string, unknown> = {};
  #resumeSecret = '';
  #resumeTries = 0;
  #resumeTimer: ReturnType<typeof setTimeout> | null = null;
  #resumeDeadline: ReturnType<typeof setTimeout> | null = null;
  #fatalClose = false;

  constructor() {
    this.#parts.onMessage = (m) => this.#binary(m);
    this.#parts.onLost = () => this.onVideoLost();
  }

  /**
   * `token` is only needed when the bridge listens beyond its own computer. `quality` is what the stream starts with.
   * `lock`: do not hand this connection over when another of this person's clients asks for the console.
   */
  connect(url: string, token = '', consoleMac = '', quality?: { preset: string; codec?: 'h264' | 'hevc' }, lock = false): void {
    this.disconnect();
    this.holder = null;
    this.#set('connecting', url);
    // The bridge answers each person in the language they read: it is told at the time of connecting (a later change of language
    // applies to the next connection).
    this.#url = url;
    this.#hello = { type: 'hello', ...(token ? { token } : {}), ...(consoleMac ? { console: consoleMac } : {}), ...(quality ? { quality } : {}), ...(lock ? { lock: true } : {}), lang: getLang(), client: 'gtp-web' };
    this.#openSocket();
  }

  #openSocket(resuming = false): void {
    const ws = new WebSocket(this.#url);
    ws.binaryType = 'arraybuffer';
    this.#ws = ws;
    ws.onopen = () => {
      if (this.#ws === ws) ws.send(JSON.stringify({ ...this.#hello, ...(resuming ? { resume: this.#resumeSecret } : {}) }));
    };
    ws.onmessage = (e) => {
      if (this.#ws === ws) this.#message(e.data as string | ArrayBuffer);
    };
    ws.onclose = (e) => {
      if (this.#ws === ws) {
        this.#ws = null;
        this.#stopTimer();
        this.#closeRtc();
        if (this.#resumeSecret && !this.#fatalClose && ![1001, 4401, 4403, 4409, 4410].includes(e.code) && (this.state === 'ready' || this.state === 'resuming')) {
          if (this.state === 'ready') this.#beginResume();
          return;
        }
        this.#finishClosed(e.code === 4401 ? t('You need to log in. Reloading the page opens the login window. (If the bridge needs a token, open the address the bridge printed)') : e.code === 4403 ? (this.detail.startsWith('error: ') ? this.detail.slice(7) : t('Your time for today has ended')) : e.code === 4409 ? 'another client is connected' : this.detail.startsWith('error: ') ? this.detail.slice(7) : this.detail === 'connection failed' ? this.detail : `closed (${e.code})`);
      }
    };
    // Browsers report an error before close; changing state here would lose the fact that a stream can resume.
    ws.onerror = () => {
      if (this.#ws === ws && this.state === 'connecting') this.detail = 'connection failed';
    };
  }

  #beginResume(): void {
    this.#resumeTries = 0;
    this.#sentAt.clear();
    this.#frames = 0;
    this.#bytes = 0;
    this.#set('resuming', t('Reconnecting…'));
    this.#resumeDeadline = setTimeout(() => this.#finishClosed('connection failed'), RESUME_WINDOW_MS);
    this.#resumeTimer = setTimeout(() => this.#retryResume(), RESUME_FIRST_MS);
  }

  #retryResume(): void {
    this.#resumeTimer = null;
    if (this.state !== 'resuming') return;
    this.#resumeTimer = setTimeout(() => this.#retryResume(), RESUME_RETRY_MS);
    // A try that is open has said hello and waits for the answer: on a slow line that takes more than a second, and
    // throwing it away to start over would never let any try finish. Only one that has not even opened is replaced
    // (a stalled handshake must not use up the whole grace time). The deadline ends it either way.
    const old = this.#ws;
    if (old && old.readyState === WebSocket.OPEN) return;
    if (this.#resumeTries >= RESUME_TRIES) return this.#finishClosed('connection failed');
    this.#ws = null;
    old?.close();
    this.#resumeTries++;
    this.#openSocket(true);
  }

  #stopResume(): void {
    if (this.#resumeTimer) clearTimeout(this.#resumeTimer);
    if (this.#resumeDeadline) clearTimeout(this.#resumeDeadline);
    this.#resumeTimer = null;
    this.#resumeDeadline = null;
  }

  disconnect(): void {
    // Pressed while the connection is being taken back: no socket is there to say goodbye on, and the bridge would hold
    // the console for the rest of its grace time (8 s) for a page that has given up. So one more connection goes, takes
    // the session back and at once says goodbye.
    const farewell = this.state === 'resuming' && this.#resumeSecret && this.#ws?.readyState !== WebSocket.OPEN ? this.#resumeSecret : '';
    this.#finishClosed('disconnected', this.state !== 'idle');
    if (farewell) this.#sayGoodbye(farewell);
  }

  #sayGoodbye(secret: string): void {
    const ws = new WebSocket(this.#url);
    const end = setTimeout(() => ws.close(), RESUME_WINDOW_MS);
    ws.onopen = () => ws.send(JSON.stringify({ ...this.#hello, resume: secret }));
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      const m = JSON.parse(e.data) as { type?: string };
      if (m.type !== 'ready' && m.type !== 'error') return;
      if (m.type === 'ready') ws.send(JSON.stringify({ type: 'bye' }));
      clearTimeout(end);
      ws.close();
    };
    ws.onclose = () => clearTimeout(end);
  }

  #finishClosed(detail: string, notify = true): void {
    const ws = this.#ws;
    this.#ws = null;
    this.#stopResume();
    this.#resumeSecret = '';
    this.#fatalClose = false;
    this.#stopTimer();
    this.#closeRtc();
    if (ws && ws.readyState <= 1) {
      try {
        ws.send(JSON.stringify({ type: 'bye' }));
      } catch {
        /* not open yet */
      }
      ws.close();
    }
    if (notify) this.#set('closed', detail);
  }

  sendJson(o: unknown): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(o));
  }

  requestKeyframe(): void {
    this.sendJson({ type: 'keyframe' });
  }

  /** Send the pad if it changed since the last send, or if the keepalive is due. */
  sendPad(state: VirtualPadState, withMotion: boolean, now: number): void {
    if (this.state !== 'ready' || this.#ws?.readyState !== WebSocket.OPEN) return;
    const bytes = encodePad(0, state, withMotion);
    const lastButtons = (this.#last[5] ?? 0) | ((this.#last[6] ?? 0) << 8);
    // A press released during a stall still needs one down packet before its release.
    this.#pendingButtons |= (bytes[5]! | (bytes[6]! << 8)) & ~lastButtons;
    if (bytes[7]! > (this.#last[7] ?? 0)) this.#pendingL2 = Math.max(this.#pendingL2, bytes[7]!);
    if (bytes[8]! > (this.#last[8] ?? 0)) this.#pendingR2 = Math.max(this.#pendingR2, bytes[8]!);
    this.#pendingPad = bytes;
    this.#flushPad(now);
  }

  #flushPad(now: number): void {
    if (!this.#pendingPad || this.state !== 'ready' || this.#ws?.readyState !== WebSocket.OPEN) return;
    if (now < this.#holdUntil) return;
    const bytes = this.#pendingPad.slice();
    const view = new DataView(bytes.buffer);
    const buttons = view.getUint16(5, true);
    // Pressed in what goes out, but not in the state as it is now: a press kept from a stall.
    const kept = (this.#pendingButtons & ~buttons) !== 0 || this.#pendingL2 > bytes[7]! || this.#pendingR2 > bytes[8]!;
    view.setUint16(5, buttons | this.#pendingButtons, true);
    bytes[7] = Math.max(bytes[7]!, this.#pendingL2);
    bytes[8] = Math.max(bytes[8]!, this.#pendingR2);
    let same = bytes.length === this.#last.length;
    for (let i = 5; same && i < bytes.length; i++) if (bytes[i] !== this.#last[i]) same = false;
    if (same && now - this.#lastSendAt < KEEPALIVE_MS) return;
    view.setUint32(1, this.#seq + 1, true);
    if (!this.#sendBinary(bytes, true)) return;
    this.#seq++;
    if (!same) this.#repeatPad(bytes, this.#seq);
    this.#last = bytes;
    this.#lastSendAt = now;
    this.#pendingButtons = 0;
    this.#pendingL2 = 0;
    this.#pendingR2 = 0;
    if (kept) this.#holdUntil = now + PAD_TAP_HOLD_MS;
    this.#sentAt.set(this.#seq, now);
    if (this.#sentAt.size > 512) this.#sentAt.delete(this.#sentAt.keys().next().value as number);
  }

  /** A changed pad that went over the data channel goes again at PAD_REPEAT_MS, unless a newer one has gone since. */
  #repeatPad(bytes: Uint8Array, seq: number): void {
    const dc = this.#dc;
    if (!dc || dc.readyState !== 'open') return;
    for (const ms of PAD_REPEAT_MS) {
      const timer = setTimeout(() => {
        this.#repeatTimers.delete(timer);
        if (this.#seq !== seq || this.#dc !== dc || dc.readyState !== 'open' || dc.bufferedAmount > PAD_DC_BACKLOG_BYTES) return;
        try {
          dc.send(bytes as Uint8Array<ArrayBuffer>);
        } catch {
          /* closing: the next change or the keep-alive goes over the WebSocket */
        }
      }, ms);
      this.#repeatTimers.add(timer);
    }
  }

  /** Over the data channel when it is open, otherwise over the WebSocket. */
  #sendBinary(bytes: Uint8Array, pad = false): boolean {
    const dc = this.#dc;
    if (dc && dc.readyState === 'open') {
      if (pad && dc.bufferedAmount > PAD_DC_BACKLOG_BYTES) return false;
      try {
        dc.send(bytes as Uint8Array<ArrayBuffer>);
        return true;
      } catch {
        /* closing: the WebSocket takes it */
      }
    }
    if (this.#ws?.readyState === WebSocket.OPEN) {
      if (pad && this.#ws.bufferedAmount > PAD_WS_BACKLOG_BYTES) return false;
      this.#ws.send(bytes as Uint8Array<ArrayBuffer>);
      return true;
    }
    return false;
  }

  /** Offer the bridge a data channel. Called once the bridge is ready; nothing changes if it never opens. */
  async #startRtc(): Promise<void> {
    if (typeof RTCPeerConnection === 'undefined' || !rtcWanted() || this.#rtcTries >= RTC_TRIES) return;
    this.#rtcTries++;
    const ws = this.#ws;
    let attempt: RTCPeerConnection | null = null;
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      attempt = pc;
      // Agreed in advance (no opening handshake), unordered and with no retransmits of the page's own: a pad change is
      // sent twice more by itself (PAD_REPEAT_MS) and the whole state every 100 ms, and a stale one is worse than none.
      const dc = pc.createDataChannel('gtp', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
      dc.binaryType = 'arraybuffer';
      this.#pc = pc;
      dc.onopen = () => {
        if (this.#pc !== pc) return;
        if (this.#rtcTimer) clearTimeout(this.#rtcTimer);
        this.#rtcTimer = null;
        this.#dc = dc;
        this.#lastChannelAt = performance.now();
        this.transport = 'udp';
        // The bridge moves the picture once something came through: a ping does, and measures the new way at once.
        dc.send(encodePing(performance.now()));
        this.onChange();
      };
      dc.onmessage = (e) => {
        if (this.#pc !== pc) return;
        this.#lastChannelAt = performance.now();
        this.#fromChannel(new Uint8Array(e.data as ArrayBuffer));
      };
      dc.onclose = () => this.#rtcGone(pc);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') this.#rtcGone(pc);
      };
      await pc.setLocalDescription(await pc.createOffer());
      if (this.#pc !== pc || this.#ws !== ws) return;
      this.sendJson({ type: 'rtc-offer', sdp: pc.localDescription?.sdp ?? '' });
      this.#rtcTimer = setTimeout(() => {
        if (this.#pc === pc && this.#dc === null) this.#closeRtc();
      }, RTC_OPEN_MS);
    } catch {
      if (this.#ws === ws && this.#pc === attempt) this.#closeRtc();
    }
  }

  async #answer(m: { sdp?: unknown; error?: unknown }): Promise<void> {
    const pc = this.#pc;
    if (!pc) return;
    if (typeof m.sdp !== 'string') return this.#closeRtc();
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
    } catch {
      if (this.#pc === pc) this.#closeRtc();
    }
  }

  /** The channel went: everything goes back to the WebSocket (the bridge notices on its side and does the same). */
  #rtcGone(pc: RTCPeerConnection): void {
    if (this.#pc !== pc) return;
    const wasOpen = this.#dc !== null;
    this.#closeRtc();
    if (wasOpen) {
      this.onVideoLost(); // what was on its way is lost: wait for the key frame the bridge asks for
      this.onChange();
      // The WebSocket carries on meanwhile; the channel may come back (the Wi-Fi was only away for a moment).
      const ws = this.#ws;
      setTimeout(() => {
        if (this.#ws === ws && ws?.readyState === WebSocket.OPEN && this.state === 'ready' && !this.#pc) void this.#startRtc();
      }, RTC_RETRY_MS);
    }
  }

  #closeRtc(): void {
    if (this.#rtcTimer) clearTimeout(this.#rtcTimer);
    this.#rtcTimer = null;
    if (this.#soundTimer !== null) clearTimeout(this.#soundTimer);
    this.#soundTimer = null;
    this.#sound = new SoundOrder();
    const pc = this.#pc;
    this.#pc = null;
    this.#dc = null;
    this.transport = 'tcp';
    try {
      pc?.close();
    } catch {
      /* already closed */
    }
  }

  #fromChannel(bytes: Uint8Array): void {
    if (bytes[0] === MSG.PART) this.#parts.push(bytes, performance.now());
    else if (bytes[0] === MSG.SOUND) {
      for (const a of this.#sound.push(bytes, performance.now())) this.#binary(a);
      this.#waitSound();
    } else this.#binary(bytes);
  }

  #waitSound(): void {
    if (this.#soundTimer !== null) clearTimeout(this.#soundTimer);
    this.#soundTimer = null;
    const deadline = this.#sound.deadline;
    if (deadline === null) return;
    // The picture's 50 ms timer is too coarse for sound; wake only at a held frame's deadline.
    this.#soundTimer = setTimeout(() => {
      this.#soundTimer = null;
      for (const a of this.#sound.tick(performance.now())) this.#binary(a);
      this.#waitSound();
    }, Math.max(0, deadline - performance.now()));
  }

  #set(state: BridgeState, detail: string): void {
    this.state = state;
    this.detail = detail;
    this.onChange();
  }

  #stopTimer(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#padTimer) clearInterval(this.#padTimer);
    this.#padTimer = null;
    for (const timer of this.#repeatTimers) clearTimeout(timer);
    this.#repeatTimers.clear();
    this.#pendingPad = null;
    this.#pendingButtons = 0;
    this.#pendingL2 = 0;
    this.#pendingR2 = 0;
    this.#holdUntil = 0;
    this.#last = new Uint8Array(0);
    if (this.#partTimer) clearInterval(this.#partTimer);
    this.#partTimer = null;
  }

  #message(data: string | ArrayBuffer): void {
    if (typeof data === 'string') {
      let m: { type?: string; [k: string]: unknown };
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (m.type === 'ready') {
        if (this.state === 'resuming' && m.resumed !== true) return this.#finishClosed('connection failed');
        this.#stopResume();
        this.#stopTimer();
        this.#resumeSecret = typeof m.resume === 'string' ? m.resume : '';
        this.#fatalClose = false;
        this.link = String(m.link ?? '');
        this.#set('ready', `link: ${this.link}`);
        this.#padTimer = setInterval(() => this.#flushPad(performance.now()), KEEPALIVE_MS);
        this.#timer = setInterval(() => {
          this.fpsIn = this.#frames;
          this.kbpsIn = Math.round((this.#bytes * 8) / 1000);
          this.#frames = 0;
          this.#bytes = 0;
          this.sendPing();
          if (this.#dc && this.#pc && performance.now() - this.#lastChannelAt > RTC_QUIET_MS) this.#rtcGone(this.#pc);
          this.onChange();
        }, 1000);
        this.#parts = new PartAssembler();
        this.#parts.onMessage = (msg) => this.#binary(msg);
        this.#parts.onLost = () => this.onVideoLost();
        this.#sound = new SoundOrder();
        this.#lastFrameId = null;
        this.#rtcTries = 0;
        this.#partTimer = setInterval(() => this.#parts.tick(performance.now()), 50);
        void this.#startRtc();
      } else if (m.type === 'rtc-answer') {
        void this.#answer(m);
      } else if (m.type === 'audio') {
        const n = (k: string): number => (typeof m[k] === 'number' ? (m[k] as number) : 0);
        this.onAudioInfo({ channels: n('channels'), bits: n('bits'), rate: n('rate'), frameSize: n('frameSize') });
      } else if (m.type === 'quota') {
        // Minutes per day, or the time until bedtime when that is less (see accounts.ts): the account window shows how much is left.
        window.dispatchEvent(new CustomEvent('gtp:quota', { detail: { remainingSeconds: typeof m.remainingSeconds === 'number' ? m.remainingSeconds : null, bedtime: m.bedtime === true } }));
      } else if (m.type === 'stats') {
        this.serverStats = m;
      } else if (m.type === 'status' || m.type === 'error') {
        if (m.type === 'error' && ['unauthorized', 'quota-exhausted', 'quota-ended', 'outside-hours', 'link-closed', 'busy', 'link', 'resume-gone'].includes(String(m.code))) this.#fatalClose = true;
        if (m.type === 'error' && m.code === 'busy') this.holder = readHolder(m.holder);
        this.detail = `${m.type === 'error' ? 'error' : String(m.state)}: ${String(m.detail ?? m.message ?? '')}`;
        this.onChange();
      }
      return;
    }
    this.#binary(new Uint8Array(data));
  }

  #binary(bytes: Uint8Array): void {
    if (bytes[0] === MSG.VIDEO) {
      const v = decodeVideo(bytes);
      if (!v) return;
      // Around a switch between the two ways a frame may come after a newer one; decoding it then breaks the picture.
      // A key frame is always taken: a new stream from the console starts with one and counts from 0 again.
      if (this.#lastFrameId !== null && !v.header.key) {
        const back = (this.#lastFrameId - v.header.frameId) | 0;
        if (back >= 0 && back < 64) return;
      }
      this.#lastFrameId = v.header.frameId;
      this.#frames++;
      this.#bytes += bytes.length;
      this.#noteLatency(v.header);
      this.onVideo(v.header, v.payload);
    } else if (bytes[0] === MSG.AUDIO) {
      const a = decodeAudio(bytes);
      if (a) this.onAudio(a.lost, a.payload);
    } else if (bytes[0] === MSG.RUMBLE) {
      const r = decodeRumble(bytes);
      if (r) this.onRumble(r.strong, r.weak);
    } else if (bytes[0] === MSG.PONG) {
      const p = decodePong(bytes);
      if (p) this.rttMs = this.rttMs === 0 ? performance.now() - p.clientTime : this.rttMs * 0.7 + (performance.now() - p.clientTime) * 0.3;
    }
  }

  sendPing(): void {
    this.#sendBinary(encodePing(performance.now()));
  }

  #noteLatency(h: VideoHeader): void {
    if (h.inputSeq === 0 || h.inputSeq <= this.#measuredSeq) return;
    const sent = this.#sentAt.get(h.inputSeq);
    this.#measuredSeq = h.inputSeq;
    if (sent === undefined) return;
    this.#latencies.push(performance.now() - sent);
    if (this.#latencies.length > 30) this.#latencies.shift();
    const sorted = [...this.#latencies].sort((a, b) => a - b);
    this.inputLatencyMs = sorted[Math.floor(sorted.length / 2)]!;
  }
}
