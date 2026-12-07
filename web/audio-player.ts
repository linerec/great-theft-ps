// SPDX-License-Identifier: AGPL-3.0-only
//
// Plays the console's sound in the page. This project's own.
//
// The bridge sends the sound as Opus frames (about 10 ms each) and tells the page the format once. Here they are
// decoded with the browser's WebCodecs AudioDecoder and played with Web Audio, each piece placed on the sound card's
// clock by AudioScheduler so that the pieces follow each other seamlessly and the delay stays near a target that follows
// the picture's delay (the picture is held back a little to show it evenly; the sound has to be held back the same).
// The target moves while the sound plays: a short silence or a frame left out, faded on both sides (fadePlane).
//
// What can go wrong, and what is done:
//  - A browser lets a page make sound only after a tap or click. unlock() makes the audio context and must be called in
//    the tap that connects. On an iPhone the silent switch mutes Web Audio unless the audio session is set to
//    "playback" (navigator.audioSession, where there is one).
//  - AudioDecoder does not exist everywhere: Safari has it from version 26 (iOS 26), earlier ones do not. And browsers
//    decode Opus only up to 2 channels. Then there is no sound, and `reason` says why in words for the page.
//  - A frame that never came (null from the bridge) is time that passes in silence.
//  - A hidden tab is not listened to: nothing is decoded, and when it is shown again the schedule starts afresh.
//
// STATUS: the logic is tested with a stand-in decoder and audio context (test/audio-player.test.ts). NOT yet heard with
// a real console's sound, and not yet tried on an iPhone.

import { N_, t, type Vars } from '../src/i18n/index.ts';
import { AudioScheduler } from './audio-schedule.ts';

export interface AudioInfo {
  channels: number;
  bits: number;
  rate: number;
  frameSize: number;
}

// The parts of the browser that are used, as small interfaces, so that tests can stand in for them.
export interface AudioDataLike {
  timestamp: number;
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  copyTo(destination: Float32Array, options: { planeIndex: number; format: 'f32-planar' }): void;
  close(): void;
}
export interface AudioDecoderLike {
  readonly decodeQueueSize: number;
  configure(config: { codec: 'opus'; sampleRate: number; numberOfChannels: number }): void;
  decode(chunk: unknown): void;
  close(): void;
}
export interface AudioBufferLike {
  copyToChannel(source: Float32Array, channel: number): void;
}
export interface AudioNodeLike {
  connect(to: unknown): void;
}
export interface AudioContextLike {
  readonly currentTime: number;
  /** Seconds from a sample being scheduled to it leaving the speaker, where the browser says (Chrome, Firefox). */
  readonly outputLatency?: number;
  /** The part of that the audio context itself adds (Safari has only this). */
  readonly baseLatency?: number;
  readonly state: string;
  readonly destination: unknown;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource(): AudioNodeLike & { buffer: unknown; start(when: number): void };
  createGain(): AudioNodeLike & { gain: { value: number } };
  /** A destination that makes a MediaStream of what reaches it (for recording a clip). Not every browser has it. */
  createMediaStreamDestination?(): AudioNodeLike & { stream: unknown };
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}

export interface AudioPlayerDeps {
  createContext?: () => AudioContextLike;
  /** Whether this browser can decode that Opus stream (AudioDecoder.isConfigSupported). Undefined: no AudioDecoder here. */
  isConfigSupported?: (config: { codec: 'opus'; sampleRate: number; numberOfChannels: number }) => Promise<boolean>;
  createDecoder?: (init: { output: (data: AudioDataLike) => void; error: (e: Error) => void }) => AudioDecoderLike;
  createChunk?: (init: { type: 'key'; timestamp: number; data: Uint8Array }) => unknown;
  /** Set the audio session to "playback" so that a phone's silent switch does not mute the page. */
  configureSession?: () => void;
}

export type AudioState = 'idle' | 'unsupported' | 'playing' | 'muted' | 'hidden';

export interface AudioStats {
  state: AudioState;
  /** Why there is no sound, in words for the page, in the language it has now (empty when there is; see refreshLanguage). */
  reason: string;
  info: AudioInfo | null;
  frames: number;
  concealed: number;
  decoded: number;
  /** Pieces dropped because the sound was running behind (a burst, or a decoder that fell behind). */
  dropped: number;
  underruns: number;
  errors: number;
  /** How much sound is waiting to be played, ms. */
  delayMs: number;
}

/** WebCodecs decodes Opus up to two channels in the browsers that have it. */
const MAX_CHANNELS = 2;
/** A decoder that has this many frames waiting has fallen behind: new ones are left out until it catches up. */
const MAX_DECODE_QUEUE = 20;
/** How often a decoder that failed is made again within one stream. */
const MAX_DECODER_REMAKES = 3;
const MIN_DELAY_SEC = 0.04;
const MAX_DELAY_SEC = 0.3;
const DEFAULT_DELAY_SEC = 0.08;
/** How long a piece fades in or out next to a seam where the scheduler put in a silence or left a frame out. */
const FADE_SEC = 0.002;

/** Fade the first (`fadeIn`) or last `count` samples of a plane in or out, linearly: a seam without a click. */
export function fadePlane(plane: Float32Array, count: number, fadeIn: boolean, fadeOut: boolean): void {
  const n = Math.min(count, Math.floor(plane.length / 2));
  if (n <= 0) return;
  for (let k = 0; k < n; k++) {
    const g = k / n;
    if (fadeIn) plane[k]! *= g;
    if (fadeOut) plane[plane.length - 1 - k]! *= g;
  }
}

const realDeps = (): Required<AudioPlayerDeps> => ({
  createContext: () => {
    const Ctx: typeof AudioContext | undefined = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) throw new Error('no AudioContext in this browser'); // a technical detail, like the messages browsers give
    return new Ctx({ latencyHint: 'interactive' }) as unknown as AudioContextLike;
  },
  isConfigSupported: async (config) => {
    const Decoder = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder;
    if (!Decoder) return false;
    try {
      return (await Decoder.isConfigSupported(config)).supported === true;
    } catch {
      return false;
    }
  },
  createDecoder: (init) => new AudioDecoder(init as AudioDecoderInit) as unknown as AudioDecoderLike,
  createChunk: (init) => new EncodedAudioChunk(init),
  configureSession: () => {
    try {
      const session = (navigator as { audioSession?: { type: string } }).audioSession;
      if (session) session.type = 'playback';
    } catch {
      /* not there, or not allowed: the silent switch may mute the page */
    }
  },
});

export class AudioPlayer {
  #deps: Required<AudioPlayerDeps>;
  #ctx: AudioContextLike | null = null;
  #gain: (AudioNodeLike & { gain: { value: number } }) | null = null;
  #tap: (AudioNodeLike & { stream: unknown }) | null = null;
  #decoder: AudioDecoderLike | null = null;
  #scheduler = new AudioScheduler({ targetDelaySec: DEFAULT_DELAY_SEC });
  #frameSec = 0.01;
  #frameIndex = 0;
  #muted = false;
  #volume = 1;
  #visible = true;
  /** Why there is no sound, as the sentence and its values, so that it can be said again in another language. */
  #unsupported: { en: string; vars?: Vars } | null = null;
  #generation = 0;
  stats: AudioStats = { state: 'idle', reason: '', info: null, frames: 0, concealed: 0, decoded: 0, dropped: 0, underruns: 0, errors: 0, delayMs: 0 };

  constructor(deps: AudioPlayerDeps = {}) {
    this.#deps = { ...realDeps(), ...deps };
  }

  /**
   * Make the audio context. Browsers only allow sound after a tap or click, so call this inside the handler of the tap
   * that connects, before anything is awaited. Safe to call again. Returns false when no sound is possible here.
   */
  unlock(): boolean {
    try {
      this.#deps.configureSession();
      if (!this.#ctx) {
        this.#ctx = this.#deps.createContext();
        this.#gain = this.#ctx.createGain();
        this.#gain.connect(this.#ctx.destination);
        this.#applyGain();
      }
      void this.#ctx.resume().catch(() => {});
      // An iPhone is fully unlocked by playing something, even a single silent sample, inside the tap.
      const silent = this.#ctx.createBuffer(1, 1, 22050);
      const source = this.#ctx.createBufferSource();
      source.buffer = silent;
      source.connect(this.#ctx.destination);
      source.start(0);
      return true;
    } catch (error) {
      this.#setUnsupported(N_('This browser cannot play sound ({message})'), { message: (error as Error).message });
      return false;
    }
  }

  /** The bridge told the format: set up the decoder. Call after unlock(). */
  async start(info: AudioInfo): Promise<void> {
    const generation = ++this.#generation;
    this.#closeDecoder();
    this.stats.info = info;
    this.#frameIndex = 0;
    this.#scheduler.reset();
    this.#frameSec = info.rate > 0 ? info.frameSize / info.rate : 0.01;
    if (!this.#ctx) return this.#setUnsupported(N_('Sound is not unlocked yet (it unlocks when you press Connect)'));
    if (info.channels < 1 || info.channels > MAX_CHANNELS) {
      return this.#setUnsupported(N_('The PS5 sends {channels}-channel sound, and the browser can only decode up to {max} channels'), { channels: info.channels, max: MAX_CHANNELS });
    }
    const config = { codec: 'opus' as const, sampleRate: info.rate, numberOfChannels: info.channels };
    if (!(await this.#deps.isConfigSupported(config))) {
      return this.#setUnsupported(N_('This browser cannot decode sound (Opus). On an iPhone it needs iOS 26 or later'));
    }
    if (generation !== this.#generation) return; // a newer start() or a close() came while we waited
    this.#remakes = 0;
    try {
      this.#makeDecoder(config, generation);
    } catch (error) {
      return this.#setUnsupported(N_('Could not create the sound decoder ({message})'), { message: (error as Error).message });
    }
    this.#unsupported = null;
    this.#refreshState();
  }

  /** One Opus frame from the bridge, or (lost) the news that a frame never came. */
  push(lost: boolean, payload: Uint8Array): void {
    if (!this.#ctx || !this.#decoder || this.#muted || !this.#visible) return;
    // Losses and decoder queue drops still occupy their sample time when asynchronous output arrives later.
    const timestamp = Math.round(this.#frameIndex++ * this.#frameSec * 1e6);
    if (lost) {
      this.stats.concealed++;
      return;
    }
    this.stats.frames++;
    if (this.#decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      this.#queueDropped++;
      this.stats.dropped = this.#queueDropped + this.#scheduler.dropped;
      return;
    }
    try {
      this.#positions.push(timestamp);
      if (this.#positions.length > MAX_DECODE_QUEUE * 4) this.#positions.shift(); // a decoder that gives nothing back must not grow this
      this.#decoder.decode(this.#deps.createChunk({ type: 'key', timestamp, data: payload }));
    } catch {
      this.#positions.pop();
      this.stats.errors++;
    }
  }

  /**
   * A decoder that reports an error is closed by the browser and decodes nothing more: the sound was gone until the next
   * connect. It is made again, a few times at most (one that fails at once every time is not worth a loop).
   */
  #makeDecoder(config: { codec: 'opus'; sampleRate: number; numberOfChannels: number }, generation: number): void {
    this.#positions = [];
    const decoder = this.#deps.createDecoder({
      output: (data) => this.#decoded(data, generation),
      error: () => {
        this.stats.errors++;
        if (generation !== this.#generation || this.#decoder !== decoder) return;
        this.#decoder = null;
        if (this.#remakes++ >= MAX_DECODER_REMAKES) return;
        try {
          this.#makeDecoder(config, generation);
          this.#scheduler.reset();
        } catch {
          /* no decoder then: silent, as before */
        }
      },
    });
    decoder.configure(config);
    this.#decoder = decoder;
  }
  #remakes = 0;
  /**
   * Where each frame given to the decoder belongs on the sample timeline, in the order they went in. The decoder gives one
   * piece back per frame, in order, but stamps them one after another from the first (seen in Chrome: frames stamped
   * 0, 10, 20, 30, 60, 70 ms come out as 0, 10, 20, 30, 40, 50), so the place of a lost frame cannot be read from its output.
   */
  #positions: number[] = [];

  #decoded(data: AudioDataLike, generation: number): void {
    try {
      const position = generation === this.#generation ? (this.#positions.shift() ?? data.timestamp) : data.timestamp;
      const ctx = this.#ctx;
      if (!ctx || generation !== this.#generation || this.#muted || !this.#visible) return;
      this.stats.decoded++;
      const start = this.#scheduler.place(ctx.currentTime, data.numberOfFrames / data.sampleRate, position);
      this.stats.underruns = this.#scheduler.underruns;
      this.stats.dropped = this.#queueDropped + this.#scheduler.dropped;
      this.stats.delayMs = Math.round(this.#scheduler.bufferedSec(ctx.currentTime) * 1000);
      if (start === null) return;
      const channels = Math.min(data.numberOfChannels, MAX_CHANNELS);
      const buffer = ctx.createBuffer(channels, data.numberOfFrames, data.sampleRate);
      const plane = new Float32Array(data.numberOfFrames);
      const fadeIn = this.#scheduler.fadeIn;
      const fadeOut = this.#scheduler.fadeOut;
      for (let c = 0; c < channels; c++) {
        data.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        if (fadeIn || fadeOut) fadePlane(plane, Math.round(data.sampleRate * FADE_SEC), fadeIn, fadeOut);
        buffer.copyToChannel(plane, c);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.#gain ?? ctx.destination);
      source.start(start);
    } finally {
      data.close();
    }
  }
  /** Frames left out because the decoder had fallen behind. */
  #queueDropped = 0;

  /**
   * The sound card's own delay, seconds, as the browser reports it: outputLatency, or baseLatency where only that is
   * there; undefined when neither is (or before the context exists). See audioTargetMs in audio-schedule.ts.
   */
  get outputLatency(): { outputLatencySec?: number; baseLatencySec?: number } {
    const ctx = this.#ctx;
    if (!ctx) return {};
    return { ...(typeof ctx.outputLatency === 'number' ? { outputLatencySec: ctx.outputLatency } : {}), ...(typeof ctx.baseLatency === 'number' ? { baseLatencySec: ctx.baseLatency } : {}) };
  }

  /**
   * Where the sound should lag, ms (audioTargetMs: as long as the picture takes from arriving to being seen). It is
   * reached while the sound plays (audio-schedule.ts). Never under 40 ms: that is the cushion that absorbs a piece of
   * sound that comes late.
   */
  setTargetDelayMs(ms: number): void {
    this.#scheduler.setTarget(Math.min(MAX_DELAY_SEC, Math.max(MIN_DELAY_SEC, ms / 1000)));
  }

  setMuted(muted: boolean): void {
    if (muted === this.#muted) return;
    this.#muted = muted;
    if (!muted) this.#scheduler.reset(); // what was not played is gone; start afresh
    this.#applyGain();
    this.#refreshState();
  }

  get muted(): boolean {
    return this.#muted;
  }

  /**
   * The audio context's state: 'running', 'suspended' (no tap yet, or a hidden tab), 'interrupted' (an iPhone after a
   * call or an alarm), or 'none' (no context made yet). Anything but 'running' while the stream is up means silence
   * until unlock() is called again, in a tap.
   */
  get contextState(): string {
    return this.#ctx?.state ?? 'none';
  }

  /** 0 to 1. */
  setVolume(volume: number): void {
    this.#volume = Math.min(1, Math.max(0, volume));
    this.#applyGain();
  }

  /**
   * The sound as a MediaStream, for a recorder to put into a clip. It is taken after the volume and the mute, so a clip
   * has what the person hears. Null when there is no audio context yet (nothing was played) or the browser cannot make one.
   */
  captureStream(): unknown {
    const ctx = this.#ctx;
    if (!ctx || !this.#gain || !ctx.createMediaStreamDestination) return null;
    try {
      this.#tap ??= ctx.createMediaStreamDestination();
      this.#gain.connect(this.#tap); // connecting the same two nodes again changes nothing
      return this.#tap.stream;
    } catch {
      return null;
    }
  }

  /** Nobody listens to a hidden tab: nothing is decoded; shown again, the schedule starts afresh. */
  setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    this.#scheduler.reset();
    if (this.#ctx) void (visible ? this.#ctx.resume() : this.#ctx.suspend()).catch(() => {});
    this.#refreshState();
  }

  /** The connection ended: stop decoding. The audio context stays, so that the next connection needs no new tap. */
  close(): void {
    this.#generation++;
    this.#closeDecoder();
    this.#scheduler.reset();
    this.stats = { state: this.#unsupported ? 'unsupported' : 'idle', reason: this.#unsupported ? t(this.#unsupported.en, this.#unsupported.vars) : '', info: null, frames: 0, concealed: 0, decoded: 0, dropped: 0, underruns: 0, errors: 0, delayMs: 0 };
    this.#queueDropped = 0;
    this.#scheduler.underruns = 0;
    this.#scheduler.dropped = 0;
  }

  /** Give the audio context back (the page is closing). */
  destroy(): void {
    this.close();
    const ctx = this.#ctx;
    this.#ctx = null;
    this.#gain = null;
    this.#tap = null;
    if (ctx) void ctx.close().catch(() => {});
  }

  #applyGain(): void {
    if (this.#gain) this.#gain.gain.value = this.#muted ? 0 : this.#volume;
  }

  #closeDecoder(): void {
    try {
      this.#decoder?.close();
    } catch {
      /* already closed */
    }
    this.#decoder = null;
    this.#positions = [];
  }

  /** `en` is the sentence (see src/i18n): it is said in the page's language now, and again when the language changes. */
  #setUnsupported(en: string, vars?: Vars): void {
    this.#unsupported = { en, vars };
    this.stats.state = 'unsupported';
    this.stats.reason = t(en, vars);
  }

  /** The page's language changed: the reason that is kept is said again in it. */
  refreshLanguage(): void {
    if (this.#unsupported) this.stats.reason = t(this.#unsupported.en, this.#unsupported.vars);
  }

  #refreshState(): void {
    if (this.#unsupported && !this.#decoder) return;
    this.stats.reason = '';
    this.stats.state = !this.#decoder ? 'idle' : this.#muted ? 'muted' : !this.#visible ? 'hidden' : 'playing';
  }
}
