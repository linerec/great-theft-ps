// SPDX-License-Identifier: AGPL-3.0-only
//
// The stream connection: what turns an accepted control connection into a picture and a way to send input.
//
// Derived from chiaki-ng (AGPL-3.0-only with an OpenSSL exception): lib/src/streamconnection.c,
// lib/src/congestioncontrol.c and lib/src/audio.c (the audio header) (commit 43728af). The order of the messages,
// their channels and chunk flags, the splitting of the first message over the MTU, the key indices and the intervals
// are transcribed from there.
//
// The sequence, over the Takion transport (UDP 9296):
//   1. BIG   client -> console: protocol version, the session id from the control connection, the launch spec
//            (resolution, frame rate, bitrate, codec; encrypted with the session keys), an ECDH public key and its
//            signature.
//   2. BANG  console -> client: its ECDH public key. Both sides derive a secret; from it and the handshake key come the
//            two packet ciphers (index 2 for what the client sends, index 3 for what the console sends).
//   3. STREAMINFO console -> client: the video profiles with their stream headers, and the audio header. The client
//            acknowledges, announces a controller and sends its own audio header.
//   4. From then on: video and audio packets arrive; the client sends a heartbeat every second, a congestion report
//            every 200 ms, controller input, and reports of broken frames or requests for a key frame.
//
// It is written against a small transport interface (StreamTransport) rather than a concrete class, so it can be tested
// with a simulated console and joined to the Takion port by a thin adapter.
//
// STATUS: checked against a simulated console in tests. NOT yet run against a real console.
// Secrets: nothing here logs keys, the session id or the launch spec.

import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

import type { VirtualPadState } from '../engine/types.ts';
import type { TakionAvPacket } from './av-packet.ts';
import { AudioReceiver, parseAudioHeader, type AudioHeader } from './audioreceiver.ts';
import { controllerStateFromPad, createIdleControllerState, type ControllerState } from './controller.ts';
import { Ecdh } from './ecdh.ts';
import { FeedbackSender } from './feedbacksender.ts';
import { GKCrypt, GKCRYPT_BLOCK_SIZE } from './gkcrypt.ts';
import { HapticsRumble } from './haptics-rumble.ts';
import { encryptLaunchSpec, formatLaunchSpec, type LaunchCodec } from './launchspec.ts';
import { PacketStats } from './packetstats.ts';
import { isPs5Target, type KnownTarget, type RpCrypt } from './rpcrypt.ts';
import { StreamStats } from './streamstats.ts';
import { CONTROLLER_TYPE, decodeTakionMessage, encodeTakionMessage, TAKION_PAYLOAD_TYPE, type TakionMessage } from './takion-proto.ts';
import { VideoReceiver, type VideoFrameInfo, type VideoProfile } from './videoreceiver.ts';

export const STREAM_PORT = 9296;
/** How often the event loop delay is sampled, in ms. */
const LOOP_PROBE_MS = 5;
const EXPECT_TIMEOUT_MS = 5000;
const AUDIO_HEADER_SIZE = 0xe;
/** What the reference sends as its own (microphone) audio header: chiaki_audio_header_set(16, 1, 48000, 480), saved. */
const MIC_AUDIO_HEADER = Uint8Array.from([0x01, 0x10, 0x00, 0x00, 0xbb, 0x80, 0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x00, 0x01]);

export type StreamErrorCode = 'transport' | 'timeout' | 'rejected' | 'disconnected' | 'invalid-response' | 'stopped';

export class StreamError extends Error {
  code: StreamErrorCode;
  constructor(code: StreamErrorCode, message: string) {
    super(message);
    this.name = 'StreamError';
    this.code = code;
  }
}

/** What the stream connection needs from the transport. The Takion port provides it through an adapter. */
export interface StreamTransport {
  /** Protocol version in use: 12 for a PS5, 9 for a PS4. */
  readonly version: number;
  /** Complete the transport handshake. */
  connect(): Promise<void>;
  /** A reliable message. `chunkFlags` is 1 for a whole message or the last piece of one, 0 for a piece that is continued. */
  sendMessageData(chunkFlags: number, channel: number, payload: Uint8Array): void;
  /** A further piece of a message started with sendMessageData(0, ...). */
  sendMessageDataCont(chunkFlags: number, channel: number, payload: Uint8Array): void;
  setCrypt(local: GKCrypt, remote: GKCrypt): void;
  sendCongestion(received: number, lost: number): void;
  sendFeedbackState(seqNum: number, payload: Uint8Array): void;
  sendFeedbackHistory(seqNum: number, payload: Uint8Array, eventCount: number): void;
  /**
   * The tuning `fecAwareReorder`, told to the transport before connect(). Optional: a transport that does not put
   * video packets in order itself has nothing to do with it.
   */
  setFecAwareReorder?(on: boolean): void;
  close(): void;
  events: {
    /** A protobuf message from the console (data type 0). */
    onProtobuf?: (payload: Uint8Array) => void;
    onAv?: (packet: TakionAvPacket) => void;
    /** The console's rumble (data type 7): the strong (left) and weak (right) motor, 0..255 each. */
    onRumble?: (left: number, right: number) => void;
    /** Pad info (data type 9) or trigger effects (11): the DualSense's, not used, only counted. */
    onPadData?: (kind: 'padInfo' | 'triggerEffects') => void;
    onClosed?: (reason: string) => void;
  };
}

export interface StreamVideoRequest {
  width: number;
  height: number;
  maxFps: number;
  bitrateKbps: number;
  codec: LaunchCodec;
}

/** Things that can be changed to study how the stream behaves. Defaults are the reference's. */
export interface StreamTuning {
  /** Ask for a key frame when a frame cannot be rebuilt, and drop P frames until it arrives. */
  enableIdrOnFecFailure: boolean;
  /**
   * Do not hold video packets back for 16 ms behind a lost one when its frame can be put together without it. Not in
   * the reference, and not yet tried on a real console: see videoreorder.ts.
   */
  fecAwareReorder: boolean;
  /** Never report more than this share of units as lost in a congestion report (the reference clamps the same way). */
  packetLossMax: number;
  /** How often a congestion report is sent, ms. */
  congestionIntervalMs: number;
  /** How often a heartbeat is sent, ms. */
  heartbeatIntervalMs: number;
}

export const DEFAULT_TUNING: StreamTuning = { enableIdrOnFecFailure: false, fecAwareReorder: false, packetLossMax: 0.05, congestionIntervalMs: 200, heartbeatIntervalMs: 1000 };

export interface StreamFrame {
  /** Annex B bytes. On a key frame the stream header (SPS/PPS, or VPS/SPS/PPS) is in front of the frame. */
  data: Uint8Array;
  key: boolean;
  frameIndex: number;
  width: number;
  height: number;
  info: VideoFrameInfo;
}

export interface StreamConnectionOptions {
  transport: StreamTransport;
  target: KnownTarget;
  /** The session id the console sent on the control connection. */
  sessionId: string;
  /** The session cipher state (as used by the control connection): the launch spec is encrypted with it. */
  sessionCrypt: RpCrypt;
  video: StreamVideoRequest;
  tuning?: Partial<StreamTuning>;
  /** Incoming and outgoing MTU and the round trip time. The reference's fallbacks when not measured: 1454, 1454, 1 ms. */
  mtuIn?: number;
  mtuOut?: number;
  rttMs?: number;
  /** The reference never checks the console's ECDH signature. Off by default for that reason. */
  verifyEcdhSignature?: boolean;
  onFrame?: (frame: StreamFrame) => void;
  /** The console's audio header (Opus: channels, sample rate, samples per frame), once, when the stream info arrives. */
  onAudioHeader?: (header: AudioHeader) => void;
  /** The next Opus frame in order, or null for one that was lost (the player conceals it). Frames are copies: keep them. */
  onAudio?: (frame: Uint8Array | null) => void;
  /** The console set the pad's motors: strong (left) and weak (right), 0..255 each; 0 0 stops them. */
  onRumble?: (left: number, right: number) => void;
  /**
   * Tell the console the pad is a DualSense rather than a DUALSHOCK 4. Default: for a PS5, as chiaki-ng does. A PS5 game
   * then sends its vibration as haptics (turned into rumble here, haptics-rumble.ts); to a DUALSHOCK 4 it sends none.
   */
  dualsense?: boolean;
  /** The stream ended after it had started (the console disconnected, or the transport closed). */
  onClosed?: (reason: string) => void;
  /** Progress lines. Never contains a key, the session id or the launch spec. */
  log?: (line: string) => void;
  /** How long to wait for each answer of the console during set-up. The reference waits 5000 ms. */
  expectTimeoutMs?: number;
  /** Replaced only by tests. */
  handshakeKey?: Uint8Array;
  ecdh?: Ecdh;
  stats?: StreamStats;
}

type State = 'new' | 'connecting' | 'expect-bang' | 'expect-streaminfo' | 'streaming' | 'closed';

export class StreamConnection {
  readonly stats: StreamStats;
  tuning: StreamTuning;
  /** The profiles the console announced. Empty until the stream info arrived. */
  profiles: VideoProfile[] = [];

  #o: StreamConnectionOptions;
  #state: State = 'new';
  #handshakeKey: Uint8Array;
  #ecdh: Ecdh;
  #gkLocal: GKCrypt | null = null;
  #gkRemote: GKCrypt | null = null;
  #packetStats = new PacketStats();
  #video: VideoReceiver;
  #audio: AudioReceiver;
  /** A PS5 game's vibration (haptics frames) as rumble for the page. */
  #hapticsRumble: HapticsRumble;
  #feedback: FeedbackSender | null = null;
  #controller: ControllerState = createIdleControllerState();
  #timers: Array<ReturnType<typeof setInterval>> = [];
  #earlyStreamInfo: Uint8Array | null = null;
  #wait: { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  #header: Uint8Array | null = null;
  #profileIndex = -1;
  /** When the first packet of each frame that is being put together arrived. */
  #firstUnitAt = new Map<number, number>();
  #loopDelay: IntervalHistogram | null = null;

  constructor(o: StreamConnectionOptions) {
    this.#o = o;
    this.tuning = { ...DEFAULT_TUNING, ...o.tuning };
    this.stats = o.stats ?? new StreamStats();
    // A gap of more than two and a half frame times is what a viewer sees as a hitch: 83 ms at 30 fps, 42 ms at 60.
    if (o.video.maxFps > 0) this.stats.stutterThresholdMs = Math.round(2500 / o.video.maxFps);
    this.#handshakeKey = o.handshakeKey ?? randomBytes(16);
    this.#ecdh = o.ecdh ?? new Ecdh();
    this.#video = new VideoReceiver({
      codec: o.video.codec,
      enableIdrOnFecFailure: this.tuning.enableIdrOnFecFailure,
      packetStats: this.#packetStats,
      onFrame: (frame, info) => this.#frame(frame, info),
      onCorruptFrames: (start, end) => this.#send(2, { type: TAKION_PAYLOAD_TYPE.CORRUPTFRAME, corruptPayload: { start, end } }, () => this.stats.corruptReport(start, end)),
      onIdrRequest: () => this.#send(2, { type: TAKION_PAYLOAD_TYPE.IDRREQUEST }, () => this.stats.idrRequest()),
      onFecFailure: (e) => this.stats.event('fec-failure', `frame ${e.frameIndex}${e.idrRequestSent ? ', key frame requested' : ''}`),
    });
    this.#hapticsRumble = new HapticsRumble({
      onRumble: (strong, weak) => {
        this.stats.pad.strongest = Math.max(this.stats.pad.strongest, strong);
        if (this.#state !== 'closed' || (strong === 0 && weak === 0)) this.#o.onRumble?.(strong, weak);
      },
    });
    this.#audio = new AudioReceiver({
      packetStats: this.#packetStats,
      onHeader: (h) => {
        this.stats.audio.header = { channels: h.channels, bits: h.bits, rate: h.rate, frameSize: h.frameSize };
        this.#log(`audio: ${h.channels} channel${h.channels === 1 ? '' : 's'}, ${h.rate} Hz, ${h.frameSize} samples a frame`);
        this.#o.onAudioHeader?.(h);
      },
      onFrame: (frame) => {
        if (frame) {
          this.stats.audio.frames++;
          this.stats.audio.bytes += frame.length;
        } else this.stats.audio.concealed++;
        this.#o.onAudio?.(frame);
      },
      onHaptics: (frame) => {
        this.stats.pad.hapticsFrames++;
        this.#hapticsRumble.push(frame);
      },
      log: (line) => this.#log(`audio: ${line}`),
    });
    const t = o.transport;
    t.setFecAwareReorder?.(this.tuning.fecAwareReorder);
    t.events.onProtobuf = (payload) => this.#protobuf(payload);
    t.events.onAv = (packet) => this.#av(packet);
    t.events.onRumble = (left, right) => {
      this.stats.pad.rumble++;
      this.stats.pad.strongest = Math.max(this.stats.pad.strongest, left, right);
      if (this.#state !== 'closed') this.#o.onRumble?.(left, right);
    };
    t.events.onPadData = (kind) => void this.stats.pad[kind]++;
    t.events.onClosed = (reason) => this.#ended(new StreamError('transport', reason));
  }

  get state(): State {
    return this.#state;
  }

  #log(line: string): void {
    this.#o.log?.(line);
  }

  /** Run the whole set-up. Resolves when the stream info has been handled and input and heartbeats are running. */
  async start(): Promise<void> {
    if (this.#state !== 'new') throw new StreamError('stopped', 'the stream connection was already started');
    try {
      await this.#setUp();
    } catch (e) {
      this.#abort(); // whatever stage failed: no timer, no input sender and no open transport may be left behind
      throw e;
    }
  }

  #abort(): void {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#stopTimers();
    this.#hapticsRumble.stop();
    this.#feedback?.stop();
    try {
      this.#o.transport.close();
    } catch {
      /* already closed */
    }
  }

  async #setUp(): Promise<void> {
    const o = this.#o;
    this.#state = 'connecting';
    this.#log('connecting the stream transport');
    try {
      await o.transport.connect();
    } catch (e) {
      throw new StreamError('transport', `The stream transport did not connect: ${(e as Error).message}`);
    }
    this.#checkOpen();
    this.stats.stage('transport');
    this.#startCongestionReports();

    this.#state = 'expect-bang';
    this.#log('sending the stream request (BIG)');
    const bang = this.#expect('the console did not answer the stream request (no BANG)');
    this.#sendBig();
    await bang;
    this.stats.stage('bang');
    this.#log('key exchange done');

    this.#state = 'expect-streaminfo';
    const info = this.#expect('the console did not send the stream info');
    if (this.#earlyStreamInfo) {
      const early = this.#earlyStreamInfo;
      this.#earlyStreamInfo = null;
      this.#protobuf(early);
    }
    await info;
    this.stats.stage('streaminfo');
    this.#log(`stream info received: ${this.profiles.map((p) => `${p.width}x${p.height}`).join(', ') || 'no video profile'}`);

    this.#feedback = new FeedbackSender({
      sink: { sendFeedbackState: (seq, payload) => o.transport.sendFeedbackState(seq, payload), sendFeedbackHistory: (seq, payload, count) => o.transport.sendFeedbackHistory(seq, payload, count) },
      protocolVersion: o.transport.version,
    });
    this.#feedback.setControllerState(this.#controller);
    this.#state = 'streaming';
    this.#timers.push(setInterval(() => this.#send(1, { type: TAKION_PAYLOAD_TYPE.HEARTBEAT }), this.tuning.heartbeatIntervalMs));
    this.#timers.push(setInterval(() => this.stats.tick(), 1000));
    this.#watchLoopDelay();
  }

  /**
   * How long this process keeps its own event loop from running. A frame that sits in the socket while the loop is
   * busy looks exactly like one that was late on the network; this tells the two apart. The timer behind it fires
   * every LOOP_PROBE_MS, and what is reported is how much later than that it fired, at worst, in each second.
   */
  #watchLoopDelay(): void {
    try {
      const h = monitorEventLoopDelay({ resolution: LOOP_PROBE_MS });
      h.enable();
      this.#loopDelay = h;
      this.stats.loopDelayProbe = () => {
        const worst = Math.max(0, h.max / 1e6 - LOOP_PROBE_MS);
        h.reset();
        return Number.isFinite(worst) ? worst : 0;
      };
    } catch {
      /* not available: the column stays at zero */
    }
  }

  #checkOpen(): void {
    if (this.#state === 'closed') throw new StreamError('stopped', 'the stream connection was closed');
  }

  /** A promise for the current stage, failed after the reference's 5 s. */
  #expect(timeoutMessage: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#wait = null;
        reject(new StreamError('timeout', timeoutMessage));
      }, this.#o.expectTimeoutMs ?? EXPECT_TIMEOUT_MS);
      this.#wait = { resolve, reject, timer };
    });
  }

  #stageDone(): void {
    const w = this.#wait;
    this.#wait = null;
    if (w) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  #stageFailed(e: StreamError): void {
    const w = this.#wait;
    this.#wait = null;
    if (w) {
      clearTimeout(w.timer);
      w.reject(e);
    }
  }

  /** Port of stream_connection_send_big(), including the way it is split over the MTU. */
  #sendBig(): void {
    const o = this.#o;
    const mtuIn = o.mtuIn ?? 1454;
    const mtuOut = o.mtuOut ?? 1454;
    const json = formatLaunchSpec({
      target: o.target, width: o.video.width, height: o.video.height, maxFps: o.video.maxFps, bitrateKbps: o.video.bitrateKbps, codec: o.video.codec,
      mtu: mtuIn, rttMs: o.rttMs ?? 1, handshakeKey: this.#handshakeKey,
    });
    const key = this.#ecdh.getLocalPubKey(this.#handshakeKey);
    const buf = encodeTakionMessage({
      type: TAKION_PAYLOAD_TYPE.BIG,
      bigPayload: {
        clientVersion: o.transport.version,
        sessionKey: o.sessionId,
        launchSpec: encryptLaunchSpec(json, o.sessionCrypt),
        encryptedKey: new Uint8Array(4),
        ecdhPubKey: key.publicKey,
        ecdhSig: key.signature,
      },
    });
    const mtu = Math.min(mtuIn, mtuOut) - 50; // the reference's allowance for the network's own overhead
    let total = buf.length;
    let pos = 0;
    let first = true;
    while (mtu < total + 26 || (mtu < total + 25 && !first)) {
      const size = first ? mtu - 26 : mtu - 25;
      if (first) o.transport.sendMessageData(0, 1, buf.subarray(pos, pos + size));
      else o.transport.sendMessageDataCont(0, 1, buf.subarray(pos, pos + size));
      first = false;
      pos += size;
      total -= size;
    }
    if (total > 0) {
      if (first) o.transport.sendMessageData(1, 1, buf.subarray(pos));
      else o.transport.sendMessageDataCont(1, 1, buf.subarray(pos));
    }
  }

  #send(channel: number, msg: TakionMessage, sent?: () => void): boolean {
    if (this.#state === 'closed') return false;
    try {
      this.#o.transport.sendMessageData(1, channel, encodeTakionMessage(msg));
      sent?.();
      return true;
    } catch (e) {
      this.#log(`sending a stream message failed: ${(e as Error).message}`);
      return false;
    }
  }

  #protobuf(payload: Uint8Array): void {
    let msg: TakionMessage;
    try {
      msg = decodeTakionMessage(payload);
    } catch (e) {
      this.#log(`a stream message could not be decoded: ${(e as Error).message}`);
      return;
    }
    if (msg.type === TAKION_PAYLOAD_TYPE.DISCONNECT) {
      const reason = msg.disconnectPayload?.reason ?? 'no reason given';
      this.stats.event('console-disconnect', reason);
      return this.#ended(new StreamError('disconnected', `The console ended the stream: ${reason}`));
    }
    if (this.#state === 'expect-bang') this.#bang(msg, payload);
    else if (this.#state === 'expect-streaminfo') this.#streamInfo(msg);
    // While streaming the reference only acts on DISCONNECT; the other messages are informational.
  }

  /** Port of stream_connection_takion_data_expect_bang() and stream_connection_init_crypt(). */
  #bang(msg: TakionMessage, raw: Uint8Array): void {
    if (msg.type !== TAKION_PAYLOAD_TYPE.BANG || !msg.bangPayload) {
      if (msg.type === TAKION_PAYLOAD_TYPE.STREAMINFO && !this.#earlyStreamInfo) this.#earlyStreamInfo = Uint8Array.from(raw);
      return;
    }
    const b = msg.bangPayload;
    if (!b.versionAccepted) return this.#stageFailed(new StreamError('rejected', 'The console did not accept the protocol version'));
    if (!b.encryptedKeyAccepted) return this.#stageFailed(new StreamError('rejected', 'The console did not accept the stream request (encrypted key refused)'));
    if (!b.ecdhPubKey?.length || !b.ecdhSig?.length) return this.#stageFailed(new StreamError('invalid-response', 'The console sent no key for the key exchange'));
    let secret: Uint8Array;
    try {
      secret = this.#ecdh.deriveSecret(b.ecdhPubKey, this.#handshakeKey, b.ecdhSig, { verifySignature: this.#o.verifyEcdhSignature ?? false });
    } catch (e) {
      return this.#stageFailed(new StreamError('invalid-response', `The key exchange failed: ${(e as Error).message}`));
    }
    this.#gkLocal = new GKCrypt(2, this.#handshakeKey, secret);
    this.#gkRemote = new GKCrypt(3, this.#handshakeKey, secret);
    this.#o.transport.setCrypt(this.#gkLocal, this.#gkRemote);
    this.#stageDone();
  }

  /** Port of stream_connection_takion_data_expect_streaminfo(). */
  #streamInfo(msg: TakionMessage): void {
    if (msg.type !== TAKION_PAYLOAD_TYPE.STREAMINFO || !msg.streamInfoPayload) return;
    const s = msg.streamInfoPayload;
    if (s.audioHeader.length !== AUDIO_HEADER_SIZE) return this.#stageFailed(new StreamError('invalid-response', 'The console sent an audio header of the wrong size'));
    this.profiles = s.resolution.filter((r) => r.videoHeader.length > 0).map((r) => ({ width: r.width, height: r.height, header: Uint8Array.from(r.videoHeader) }));
    this.#video.streamInfo(this.profiles);
    this.#audio.streamInfo(parseAudioHeader(Uint8Array.from(s.audioHeader)));
    // The acknowledgement goes on channel 9; the controller and the audio header on channel 1, as in the reference.
    this.#send(9, { type: TAKION_PAYLOAD_TYPE.STREAMINFOACK });
    const ok =
      this.#send(1, { type: TAKION_PAYLOAD_TYPE.CONTROLLERCONNECTION, controllerConnectionPayload: { connected: true, controllerType: (this.#o.dualsense ?? isPs5Target(this.#o.target)) ? CONTROLLER_TYPE.DUALSENSE : CONTROLLER_TYPE.DUALSHOCK4 } }) &&
      this.#send(1, { type: TAKION_PAYLOAD_TYPE.STREAMINFO, streamInfoPayload: { resolution: [], audioHeader: MIC_AUDIO_HEADER, audioChannel: [] } });
    if (!ok) return this.#stageFailed(new StreamError('transport', 'Could not answer the stream info'));
    this.#stageDone();
  }

  /** Port of stream_connection_takion_av(): decrypt with the console's cipher, then hand to the receiver. */
  #av(packet: TakionAvPacket): void {
    if (!this.#gkRemote || this.#state === 'closed') return;
    this.#gkRemote.decrypt(packet.keyPos + BigInt(GKCRYPT_BLOCK_SIZE), packet.data);
    if (packet.isVideo) {
      if (!this.#firstUnitAt.has(packet.frameIndex)) {
        if (this.#firstUnitAt.size >= 32) this.#firstUnitAt.clear(); // frames that never completed
        this.#firstUnitAt.set(packet.frameIndex, performance.now());
      }
      this.#video.avPacket(packet);
    } else {
      // Audio, and the haptics channel (a DualSense's vibration), which the receiver tells apart.
      this.#audio.avPacket(packet);
    }
  }

  #frame(frame: Uint8Array, info: VideoFrameInfo): boolean {
    if (info.isHeader) {
      this.#header = Uint8Array.from(frame);
      this.#profileIndex = info.profileIndex;
      this.stats.event('profile', `${this.profiles[info.profileIndex]?.width ?? '?'}x${this.profiles[info.profileIndex]?.height ?? '?'}`);
      return true;
    }
    const profile = this.profiles[this.#profileIndex >= 0 ? this.#profileIndex : info.profileIndex];
    // A decoder needs the parameter sets with the key frame, so they are put in front of it.
    const data = info.keyFrame && this.#header ? Buffer.concat([this.#header, frame]) : Uint8Array.from(frame);
    const firstUnitAt = this.#firstUnitAt.get(info.frameIndex);
    this.#firstUnitAt.delete(info.frameIndex);
    this.stats.frame(data.length, {
      keyFrame: info.keyFrame, fecRecovered: info.fecRecovered, framesLost: info.framesLost,
      ...(firstUnitAt !== undefined ? { assemblyMs: performance.now() - firstUnitAt } : {}),
    });
    this.#o.onFrame?.({ data, key: info.keyFrame, frameIndex: info.frameIndex, width: profile?.width ?? 0, height: profile?.height ?? 0, info });
    return true;
  }

  /** Port of the congestion control thread: count, clamp, report. */
  #startCongestionReports(): void {
    this.#timers.push(
      setInterval(() => {
        if (this.#state === 'closed') return;
        const { received, lost } = this.#packetStats.get(true);
        let r = Number(received);
        let l = Number(lost);
        const total = r + l;
        const measuredLost = l;
        if (total > 0 && l / total > this.tuning.packetLossMax) {
          l = Math.floor(total * this.tuning.packetLossMax);
          r = total - l;
        }
        this.stats.congestion(Number(received), measuredLost, l);
        try {
          this.#o.transport.sendCongestion(r & 0xffff, l & 0xffff);
        } catch {
          /* the next report will try again */
        }
      }, this.tuning.congestionIntervalMs),
    );
  }

  /** The pad state to send. Sticks and motion go as state, buttons and triggers as history events. */
  setPad(pad: VirtualPadState): void {
    controllerStateFromPad(pad, this.#controller);
    this.#feedback?.setControllerState(this.#controller);
  }

  requestKeyframe(): void {
    this.#send(2, { type: TAKION_PAYLOAD_TYPE.IDRREQUEST }, () => this.stats.idrRequest());
  }

  /**
   * Not in the reference. Tell the console that frames start..end did not reach whoever decodes them, although they
   * arrived here whole: the same CORRUPTFRAME message, on the same channel, that the video receiver sends for a frame
   * lost on the way from the console (onCorruptFrames above). The console then builds its next frames on an older one.
   * Both indices are 16 bit and both are included, as the receiver uses them; across the wrap start is above end
   * (65535..0 is two frames), which is also how the receiver sends it. For the bridge's leg to the page
   * (src/bridge/page-refs.ts): experimental, and not tried on a real console.
   *
   * False when nothing was sent: not streaming, not a pair of frame indices, or more than half the number space apart
   * (which is no range of frames, and in sequence number arithmetic not even an order).
   *
   * It is written down as an event of its own and not counted with the receiver's reports, so that the count of those
   * keeps saying what was lost between the console and here.
   */
  reportMissingFrames(start: number, end: number): boolean {
    const index = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 0xffff;
    if (this.#state !== 'streaming' || !index(start) || !index(end) || ((end - start) & 0xffff) >= 0x8000) return false;
    return this.#send(2, { type: TAKION_PAYLOAD_TYPE.CORRUPTFRAME, corruptPayload: { start, end } }, () => this.stats.event('page-missing', `${start}..${end}`));
  }

  #stopTimers(): void {
    for (const t of this.#timers.splice(0)) clearInterval(t);
    this.#loopDelay?.disable();
    this.#loopDelay = null;
    this.stats.loopDelayProbe = null;
  }

  #ended(e: StreamError): void {
    if (this.#state === 'closed') return;
    const wasStreaming = this.#state === 'streaming';
    this.#state = 'closed';
    this.#stopTimers();
    this.#hapticsRumble.stop();
    this.#feedback?.stop();
    this.#stageFailed(e);
    try {
      this.#o.transport.close();
    } catch {
      /* already closed */
    }
    if (wasStreaming && e.code !== 'stopped') this.#o.onClosed?.(e.message); // the owner knows when it stopped it itself
  }

  /** Let go of every button, tell the console, and close. */
  stop(): void {
    if (this.#state === 'closed') return;
    if (this.#state === 'streaming') {
      this.#feedback?.stop({ sendNeutral: true });
      this.#send(1, { type: TAKION_PAYLOAD_TYPE.DISCONNECT, disconnectPayload: { reason: 'Client Disconnecting' } });
    }
    this.stats.event('stopped');
    this.#ended(new StreamError('stopped', 'stopped by this side'));
  }
}
