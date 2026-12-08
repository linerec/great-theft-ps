// SPDX-License-Identifier: AGPL-3.0-only
//
// A PS5 game's vibration, as two motor strengths. Port of chiaki-ng's "rumble from haptics".
//
// Derived from chiaki-ng (AGPL-3.0-only with an OpenSSL exception): gui/src/streamsession.cpp, PushHapticsFrame (the
// non-Steam-Deck branch) and ConnectRumbleHaptics, and gui/src/controllermanager.cpp, SetHapticRumble. See NOTICE.md.
//
// Why: a PS5 game does not send the old rumble messages (Takion data type 7) to a client that says its pad is a
// DUALSHOCK 4; seen on a real PS5 (2026-12-07), where walking, melee, jumping and aiming sent none. chiaki-ng therefore
// always tells a PS5 that the pad is a DualSense (lib/src/streamconnection.c, stream_connection_send_controller_connection,
// with enable_dualsense set in gui/src/streamsession.cpp). The console then sends the DualSense's haptics: a sound for the
// pad's two voice-coil motors, in audio packets whose first payload byte is 0x02 (lib/src/takion.c), 16 bit stereo
// samples. For a pad that has ordinary motors chiaki-ng turns that sound into rumble:
//  - per haptics frame, for each channel, the mean of |sample| * 2; below 100 it counts as nothing;
//  - the stronger channel is the frame's strength (0..65535), scaled by a setting (Normal: as it is; the page has the
//    same setting, web/rumble.ts), and raised to at least 512 so that a faint one still moves a motor;
//  - every 30 ms the strengths of up to 3 waiting frames are averaged and set on both motors (SDL rumble 0..65535);
//    0 is sent once when it falls silent.
// Here the strength goes to the page as a rumble message (0..255, the top 8 bits, as SetHapticRumble does for a
// DualSense), only when it changes. Different from the reference: a 30 ms window is closed by the frames themselves (3
// frames of 10 ms) instead of a timer, and when frames stop coming for 100 ms the motors are stopped.

/** Below this mean amplitude (times 2) a frame counts as silent (chiaki-ng HAPTIC_RUMBLE_MIN_STRENGTH). */
export const HAPTIC_RUMBLE_MIN_STRENGTH = 100;
/** Frames averaged into one rumble (chiaki-ng RUMBLE_HAPTICS_PACKETS_PER_RUMBLE). */
export const FRAMES_PER_RUMBLE = 3;
/** With no frame for this long the motors are stopped. */
export const HAPTICS_SILENCE_MS = 100;
/** A frame that is not silent counts at least this much (chiaki-ng: "1 << 9", for pads that drop the low 9 bits). */
export const HAPTIC_RUMBLE_FLOOR = 1 << 9;

/** One haptics frame's strength, 0..65535 (0: silent or not a frame of 16 bit stereo samples). */
export function hapticsStrength(pcm: Uint8Array): number {
  const sampleSize = 4;
  if (pcm.length === 0 || pcm.length % sampleSize !== 0) return 0;
  const v = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const count = pcm.length / sampleSize;
  let left = 0;
  let right = 0;
  for (let i = 0; i < count; i++) {
    left += Math.abs(v.getInt16(i * sampleSize, true)) * 2;
    right += Math.abs(v.getInt16(i * sampleSize + 2, true)) * 2;
  }
  const l = Math.floor(left / count);
  const r = Math.floor(right / count);
  const strongest = Math.max(l > HAPTIC_RUMBLE_MIN_STRENGTH ? l : 0, r > HAPTIC_RUMBLE_MIN_STRENGTH ? r : 0);
  if (strongest === 0) return 0;
  return Math.min(Math.max(strongest, HAPTIC_RUMBLE_FLOOR), 0xffff);
}

export interface HapticsRumbleOptions {
  /** New motor strengths, 0..255 each (both the same here); 0 0 stops. */
  onRumble: (strong: number, weak: number) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
}

export class HapticsRumble {
  #o: Required<HapticsRumbleOptions>;
  #window: number[] = [];
  #level = 0;
  #silence: ReturnType<typeof setTimeout> | null = null;

  constructor(o: HapticsRumbleOptions) {
    this.#o = { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t), ...o };
  }

  /** One haptics frame from the console. */
  push(pcm: Uint8Array): void {
    this.#window.push(hapticsStrength(pcm));
    if (this.#window.length >= FRAMES_PER_RUMBLE) {
      const sum = this.#window.reduce((a, b) => a + b, 0);
      this.#window = [];
      this.#set(Math.floor(sum / FRAMES_PER_RUMBLE) >> 8);
    }
    if (this.#silence) this.#o.clearTimer(this.#silence);
    this.#silence = this.#o.setTimer(() => {
      this.#silence = null;
      this.#window = [];
      this.#set(0);
    }, HAPTICS_SILENCE_MS);
  }

  /** The stream ended: stop the motors if they run, and the timer. */
  stop(): void {
    if (this.#silence) this.#o.clearTimer(this.#silence);
    this.#silence = null;
    this.#window = [];
    this.#set(0);
  }

  #set(level: number): void {
    if (level === this.#level) return;
    this.#level = level;
    this.#o.onRumble(level, level);
  }
}
