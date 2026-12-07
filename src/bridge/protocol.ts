// SPDX-License-Identifier: AGPL-3.0-only
//
// Wire format between the browser client and the bridge. Shared by both sides (plain TypeScript, no Node APIs).
//
// Binary messages (little endian) start with a type byte. Control messages are JSON text frames.
//
//   PAD   (client -> bridge)  1 + u32 seq + u16 buttons + u8 l2 + u8 r2 + 4 x i16 sticks + u8 flags [+ 10 x f32 motion]
//   PING  (client -> bridge)  1 + f64 client time
//   VIDEO (bridge -> client)  1 + u8 codec + u8 flags + u32 frameId + u32 inputSeq + f64 ptsMs + payload
//   AUDIO (bridge -> client)  1 + u8 flags (bit 0: lost, no payload follows) + payload (one Opus frame)
//   PONG  (bridge -> client)  1 + f64 client time + f64 bridge time
//   RUMBLE (bridge -> client) 1 + u8 strong motor + u8 weak motor (0..255; 0 0 stops). Always on the WebSocket: a lost
//                             "stop" would leave a pad shaking.
//
// Over the WebRTC data channel (rtc/, unordered: each datagram is handed over the moment it arrives) the same messages
// go out as they are, except two that need more than a datagram can say:
//   PART  (bridge -> client)  1 + u32 message number + u16 index + u16 count + a piece of a VIDEO message
//   SOUND (bridge -> client)  1 + u16 sequence number + an AUDIO message (so that a lost or late one is noticed)

import { emptyPadState, type VirtualPadState } from '../engine/types.ts';

export const MSG = { PAD: 0x01, PING: 0x02, VIDEO: 0x10, AUDIO: 0x11, PONG: 0x12, RUMBLE: 0x13, PART: 0x20, SOUND: 0x21 } as const;
export const CODEC = { H264: 1, HEVC: 2, PNG: 3 } as const;

const PAD_BASE = 18;
const PAD_MOTION = 40;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const q16 = (v: number): number => Math.round(clamp(v, -1, 1) * 32767);

export function encodePad(seq: number, s: VirtualPadState, withMotion: boolean): Uint8Array {
  const out = new Uint8Array(PAD_BASE + (withMotion ? PAD_MOTION : 0));
  const v = new DataView(out.buffer);
  out[0] = MSG.PAD;
  v.setUint32(1, seq >>> 0, true);
  v.setUint16(5, s.buttons & 0xffff, true);
  out[7] = clamp(Math.round(s.l2), 0, 255);
  out[8] = clamp(Math.round(s.r2), 0, 255);
  v.setInt16(9, q16(s.leftX), true);
  v.setInt16(11, q16(s.leftY), true);
  v.setInt16(13, q16(s.rightX), true);
  v.setInt16(15, q16(s.rightY), true);
  out[17] = withMotion ? 1 : 0;
  if (withMotion) {
    const m = [s.gyro.x, s.gyro.y, s.gyro.z, s.accel.x, s.accel.y, s.accel.z, s.orient.x, s.orient.y, s.orient.z, s.orient.w];
    m.forEach((x, i) => v.setFloat32(PAD_BASE + i * 4, Number.isFinite(x) ? x : 0, true));
  }
  return out;
}

export function decodePad(buf: Uint8Array): { seq: number; state: VirtualPadState } | null {
  if (buf[0] !== MSG.PAD || (buf.length !== PAD_BASE && buf.length !== PAD_BASE + PAD_MOTION)) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const withMotion = (buf[17]! & 1) === 1;
  if (withMotion !== (buf.length === PAD_BASE + PAD_MOTION)) return null;
  const state = emptyPadState();
  state.buttons = v.getUint16(5, true);
  state.l2 = buf[7]!;
  state.r2 = buf[8]!;
  state.leftX = v.getInt16(9, true) / 32767;
  state.leftY = v.getInt16(11, true) / 32767;
  state.rightX = v.getInt16(13, true) / 32767;
  state.rightY = v.getInt16(15, true) / 32767;
  if (withMotion) {
    const f = (i: number): number => v.getFloat32(PAD_BASE + i * 4, true);
    const finite = (x: number): number => (Number.isFinite(x) ? x : 0);
    state.gyro = { x: finite(f(0)), y: finite(f(1)), z: finite(f(2)) };
    state.accel = { x: finite(f(3)), y: finite(f(4)), z: finite(f(5)) };
    state.orient = { x: finite(f(6)), y: finite(f(7)), z: finite(f(8)), w: finite(f(9)) };
  }
  return { seq: v.getUint32(1, true), state };
}

/** True when the state is the released pad (nothing pressed, sticks centred). */
export function isNeutral(s: VirtualPadState): boolean {
  return s.buttons === 0 && s.l2 === 0 && s.r2 === 0 && Math.abs(s.leftX) < 0.0001 && Math.abs(s.leftY) < 0.0001 && Math.abs(s.rightX) < 0.0001 && Math.abs(s.rightY) < 0.0001;
}

export interface VideoHeader {
  codec: number;
  key: boolean;
  frameId: number;
  /** Highest PAD sequence the source had applied when this frame was produced. 0 = unknown. */
  inputSeq: number;
  ptsMs: number;
}

const VIDEO_HEADER = 19;

export function encodeVideo(h: VideoHeader, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(VIDEO_HEADER + payload.length);
  const v = new DataView(out.buffer);
  out[0] = MSG.VIDEO;
  out[1] = h.codec;
  out[2] = h.key ? 1 : 0;
  v.setUint32(3, h.frameId >>> 0, true);
  v.setUint32(7, h.inputSeq >>> 0, true);
  v.setFloat64(11, h.ptsMs, true);
  out.set(payload, VIDEO_HEADER);
  return out;
}

/** One Opus frame of the console's sound, or (lost) the news that a frame never came and the player should conceal it. */
export function encodeAudio(frame: Uint8Array | null): Uint8Array {
  const out = new Uint8Array(2 + (frame ? frame.length : 0));
  out[0] = MSG.AUDIO;
  out[1] = frame ? 0 : 1;
  if (frame) out.set(frame, 2);
  return out;
}

export function decodeAudio(buf: Uint8Array): { lost: boolean; payload: Uint8Array } | null {
  if (buf[0] !== MSG.AUDIO || buf.length < 2) return null;
  const lost = (buf[1]! & 1) === 1;
  if (lost && buf.length !== 2) return null;
  if (!lost && buf.length === 2) return null; // a frame without bytes is nothing to decode
  return { lost, payload: buf.subarray(2) };
}

export function decodeVideo(buf: Uint8Array): { header: VideoHeader; payload: Uint8Array } | null {
  if (buf[0] !== MSG.VIDEO || buf.length < VIDEO_HEADER) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    header: { codec: buf[1]!, key: (buf[2]! & 1) === 1, frameId: v.getUint32(3, true), inputSeq: v.getUint32(7, true), ptsMs: v.getFloat64(11, true) },
    payload: buf.subarray(VIDEO_HEADER),
  };
}

export function encodeRumble(strong: number, weak: number): Uint8Array {
  return Uint8Array.of(MSG.RUMBLE, clamp(Math.round(strong), 0, 255), clamp(Math.round(weak), 0, 255));
}

export function decodeRumble(buf: Uint8Array): { strong: number; weak: number } | null {
  return buf[0] === MSG.RUMBLE && buf.length === 3 ? { strong: buf[1]!, weak: buf[2]! } : null;
}

export function encodePing(clientTime: number): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = MSG.PING;
  new DataView(out.buffer).setFloat64(1, clientTime, true);
  return out;
}

export function decodePing(buf: Uint8Array): number | null {
  return buf[0] === MSG.PING && buf.length === 9 ? new DataView(buf.buffer, buf.byteOffset, 9).getFloat64(1, true) : null;
}

export function encodePong(clientTime: number, bridgeTime: number): Uint8Array {
  const out = new Uint8Array(17);
  out[0] = MSG.PONG;
  const v = new DataView(out.buffer);
  v.setFloat64(1, clientTime, true);
  v.setFloat64(9, bridgeTime, true);
  return out;
}

export function decodePong(buf: Uint8Array): { clientTime: number; bridgeTime: number } | null {
  if (buf[0] !== MSG.PONG || buf.length !== 17) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, 17);
  return { clientTime: v.getFloat64(1, true), bridgeTime: v.getFloat64(9, true) };
}

// ------------------------------------------------------------------ the data channel's own framing

const PART_HEADER = 9;
/** What one piece may carry so that, with PART's header, it fits one SCTP message (rtc/sctp.ts MAX_SCTP_MESSAGE). */
export const PART_PAYLOAD = 1100;
// Retrying a lost video piece avoids breaking every picture until the next key frame, which costs about 0.9 s.
export const RTC_VIDEO_LIFETIME_MS = 400;
// The sender's final retry may still be in flight when its lifetime ends.
const PART_DELIVERY_MARGIN_MS = 50;
// Allow bursts of large pictures without retaining an unbounded stream on a bad link.
const MAX_PART_MESSAGES = 64;
const MAX_PART_BYTES = 8 * 1024 * 1024;

/** Cut a message (a VIDEO message) into pieces that fit one datagram each. */
export function encodeParts(message: Uint8Array, messageNo: number, payload = PART_PAYLOAD): Uint8Array[] {
  const count = Math.max(1, Math.ceil(message.length / payload));
  if (count > 0xffff) throw new Error('message too large to cut into parts');
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const slice = message.subarray(i * payload, Math.min(message.length, (i + 1) * payload));
    const out = new Uint8Array(PART_HEADER + slice.length);
    const v = new DataView(out.buffer);
    out[0] = MSG.PART;
    v.setUint32(1, messageNo >>> 0, true);
    v.setUint16(5, i, true);
    v.setUint16(7, count, true);
    out.set(slice, PART_HEADER);
    parts.push(out);
  }
  return parts;
}

/**
 * Puts the pieces of PART messages back together and hands the whole messages over in the order they were numbered,
 * because a picture can only be decoded in order. A message that is not whole is waited for while the bridge may
 * still be sending its lost pieces again; once a later one is whole and `waitMs` has passed, it is given up and
 * reported, so that the player can wait for the next key frame instead of decoding a broken picture. A complete
 * video key frame replaces all older pictures without a loss report, because it already recovers the picture.
 */
export class PartAssembler {
  /** Whole messages, in order. */
  onMessage: (message: Uint8Array) => void = () => {};
  /** A message was given up (`count` of them in a row). */
  onLost: (count: number) => void = () => {};
  lost = 0;
  #waitMs: number;
  /** The bridge numbers the messages of a connection from 0. */
  #next: number | null = 0;
  #pending = new Map<number, { parts: Array<Uint8Array | undefined>; got: number; size: number }>();
  #done = new Map<number, Uint8Array>();
  #bytes = 0;
  // Start at the first sign of a gap, so later messages cannot extend the sender's retry window.
  #blockedSince: number | null = null;

  constructor(waitMs = RTC_VIDEO_LIFETIME_MS + PART_DELIVERY_MARGIN_MS) {
    this.#waitMs = waitMs;
  }

  push(b: Uint8Array, now: number): void {
    if (b[0] !== MSG.PART || b.length < PART_HEADER) return;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const no = v.getUint32(1, true);
    const index = v.getUint16(5, true);
    const count = v.getUint16(7, true);
    if (count === 0 || index >= count) return;
    if (this.#next === null) this.#next = no;
    const ahead = (no - this.#next) | 0;
    if (ahead < 0) return; // given up already, or a copy of one handed over
    if (ahead > 4096) {
      // Far ahead: the stream started over (a new connection to the console). Start from here.
      this.#reset(no);
    }
    if (this.#done.has(no)) return;
    let p = this.#pending.get(no);
    if (!p) {
      p = { parts: new Array<Uint8Array | undefined>(count), got: 0, size: 0 };
      this.#pending.set(no, p);
    }
    if (p.parts.length !== count || p.parts[index]) return;
    const piece = b.subarray(PART_HEADER);
    p.parts[index] = piece;
    p.got++;
    p.size += piece.length;
    this.#bytes += piece.length;
    if (p.got === count) {
      const whole = new Uint8Array(p.size);
      let at = 0;
      for (const part of p.parts) {
        whole.set(part!, at);
        at += part!.length;
      }
      this.#pending.delete(no);
      this.#done.set(no, whole);
      if (whole.length >= VIDEO_HEADER && whole[0] === MSG.VIDEO && (whole[2]! & 1) === 1) {
        // Reporting these obsolete pictures as lost would ask the console for another key frame.
        this.#skipTo(no, false);
      }
    }
    this.#flush(now);
  }

  /** Give up on what waited too long. Call now and then (a few times a second is enough). */
  tick(now: number): void {
    this.#flush(now);
  }

  #reset(no: number): void {
    this.#next = no;
    this.#pending.clear();
    this.#done.clear();
    this.#bytes = 0;
    this.#blockedSince = null;
  }

  #skipTo(no: number, report = true): void {
    const skipped = (no - this.#next!) >>> 0;
    for (const [k, p] of this.#pending) {
      if (((k - no) | 0) < 0) {
        this.#pending.delete(k);
        this.#bytes -= p.size;
      }
    }
    for (const [k, whole] of this.#done) {
      if (((k - no) | 0) < 0) {
        this.#done.delete(k);
        this.#bytes -= whole.length;
      }
    }
    this.#next = no;
    this.#blockedSince = null;
    if (report && skipped > 0) {
      this.lost += skipped;
      this.onLost(skipped);
    }
  }

  #flush(now: number): void {
    if (this.#next === null) return;
    for (;;) {
      const whole = this.#done.get(this.#next);
      if (whole) {
        this.#done.delete(this.#next);
        this.#bytes -= whole.length;
        this.#next = (this.#next + 1) >>> 0;
        this.#blockedSince = null;
        this.onMessage(whole);
        continue;
      }
      if (this.#pending.size + this.#done.size > MAX_PART_MESSAGES || this.#bytes > MAX_PART_BYTES) {
        // Count partial and whole messages together, even if no later picture has become whole yet.
        let oldest = -1;
        for (const k of [...this.#pending.keys(), ...this.#done.keys()]) if (oldest < 0 || ((k - oldest) | 0) < 0) oldest = k;
        this.#skipTo((oldest + 1) >>> 0);
        continue;
      }
      if (this.#pending.size === 0 && this.#done.size === 0) return;
      if (this.#blockedSince === null) this.#blockedSince = now;
      if (this.#done.size === 0 || now - this.#blockedSince < this.#waitMs) return;
      // Give up everything before the oldest whole message.
      let oldest = -1;
      for (const k of this.#done.keys()) if (oldest < 0 || ((k - oldest) | 0) < 0) oldest = k;
      this.#skipTo(oldest);
    }
  }
}

export function encodeSound(seq: number, audio: Uint8Array): Uint8Array {
  const out = new Uint8Array(3 + audio.length);
  out[0] = MSG.SOUND;
  new DataView(out.buffer).setUint16(1, seq & 0xffff, true);
  out.set(audio, 3);
  return out;
}

/**
 * How long a sound frame waits for one before it that has not come (out of order, or lost and sent again by the bridge,
 * which at home takes about one round trip). Only when there is a gap, and no longer than half of the least cushion the
 * player keeps (40 ms, MIN_DELAY_SEC in web/audio-player.ts): a wait as long as the cushion would run it dry, and one
 * lost frame of 10 ms would become a restart of the sound.
 */
export const SOUND_REORDER_WAIT_MS = 20;

/**
 * Sound over the data channel: in order, with a frame that never came (or came too late to be played in turn) told to
 * the player as lost, so that it conceals it instead of shifting what follows.
 */
export class SoundOrder {
  #next: number | null = null;
  #pending = new Map<number, { audio: Uint8Array; deadline: number }>();
  #deadline: number | null = null;
  #waitMs: number;

  constructor(waitMs = SOUND_REORDER_WAIT_MS) {
    this.#waitMs = waitMs;
  }

  /** The caller only needs a timer while a later frame is held behind a gap. Uses the caller's clock, in ms. */
  get deadline(): number | null {
    return this.#deadline;
  }

  /** Ready AUDIO messages in order; `now` uses the same monotonic clock as tick(). */
  push(b: Uint8Array, now: number): Uint8Array[] {
    if (b[0] !== MSG.SOUND || b.length < 5) return [];
    const out = this.tick(now);
    const seq = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(1, true);
    if (this.#next === null) this.#next = seq;
    const ahead = (seq - this.#next) & 0xffff;
    if (ahead >= 0x8000 || this.#pending.has(seq)) return out;
    this.#pending.set(seq, { audio: b.subarray(3), deadline: now + this.#waitMs });
    out.push(...this.tick(now));
    return out;
  }

  /** Expire gaps even if no more sound arrives, so that a held frame never waits for the next packet. */
  tick(now: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    this.#deadline = null;
    if (this.#next === null) return out;
    while (this.#pending.size) {
      const frame = this.#pending.get(this.#next);
      if (frame) {
        this.#pending.delete(this.#next);
        this.#next = (this.#next + 1) & 0xffff;
        out.push(frame.audio);
        continue;
      }
      let oldest = this.#next;
      let distance = 0x10000;
      let deadline = Infinity;
      for (const [seq, held] of this.#pending) {
        const ahead = (seq - this.#next) & 0xffff;
        if (ahead < distance) {
          oldest = seq;
          distance = ahead;
        }
        deadline = Math.min(deadline, held.deadline);
      }
      if (now < deadline) {
        this.#deadline = deadline;
        break;
      }
      // A later arrival cannot extend an older held frame's wait, even when part of the gap was filled.
      for (let i = 0; i < Math.min(distance, 5); i++) out.push(encodeAudio(null));
      this.#next = oldest;
    }
    return out;
  }
}

// ------------------------------------------------------------------ control messages (JSON text frames)

export type ClientControl =
  /** `lang` is the language the person reads (see src/i18n): what the bridge says to them is in it. Untrusted: anything that is not a known language means English. */
  | { type: 'hello'; token?: string; console?: string; client: string; quality?: unknown; lock?: boolean; lang?: unknown; resume?: unknown }
  /** Lock or unlock this connection: a locked one does not let go when another of this project's clients asks for the console. */
  | { type: 'lock'; locked: boolean }
  | { type: 'quality'; preset?: string; width?: number; height?: number; fps?: number; bitrateKbps?: number; codec?: string }
  /** Once a second from the page: what went on the screen (see DisplaySample in playout.ts). Kept for study only. */
  | { type: 'display'; [key: string]: unknown }
  | { type: 'keyframe' }
  /** The page's WebRTC offer (rtc/peer.ts): it would like the picture, sound and pads over UDP. */
  | { type: 'rtc-offer'; sdp: string }
  | { type: 'bye' };

export type ServerControl =
  | { type: 'ready'; link: string; quality: unknown; resume: string; resumed?: boolean }
  | { type: 'status'; state: string; detail?: string }
  | { type: 'stats'; [key: string]: unknown }
  /** The answer to 'rtc-offer', or why there is none (then everything stays on the WebSocket). */
  | { type: 'rtc-answer'; sdp?: string; error?: string }
  | { type: 'error'; code: string; message: string };
