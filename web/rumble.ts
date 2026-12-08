// SPDX-License-Identifier: AGPL-3.0-only
//
// The console's rumble, played in the page. This project's own.
//
// The console sets two motors, strong and weak, 0..255 each, and sends a new pair whenever they change (0 0 stops them;
// src/console/takion-transport.ts parseRumble). Here they go to:
//  - a controller connected to this computer, through the Gamepad API's vibrationActuator ('dual-rumble', which has
//    the same two motors). Chrome and Edge have it for most pads; an effect lasts at most 5 s there, so a rumble that
//    the console holds longer is played again before it runs out.
//  - a PS5 controller (DualSense) plugged in by USB, over WebHID (web/dualsense-hid.ts): the Gamepad API cannot rumble
//    it in Chrome or Edge, so it gets its own report once the player has picked it in the browser's chooser.
//  - the phone itself while playing by touch, through navigator.vibrate (Android; an iPhone has no such thing). A phone
//    has one motor and no strength: short pulses, longer for a stronger rumble, never more often than every 120 ms, so
//    a game that rumbles all the time does not buzz the phone without a pause.
//
// STATUS: seen on a real PS5 (2026-12-07): told the pad was a DUALSHOCK 4, a PS5 game sent no rumble at all. Told it is
// a DualSense (as chiaki-ng does), it sends haptics, which the bridge turns into rumble (src/console/haptics-rumble.ts):
// walking and melee in a PS5 game gave 21 rumble messages here, strongest 27 of 255. How it feels on a pad or a phone
// has not been tried.

export interface ActuatorLike {
  playEffect(type: 'dual-rumble', params: { startDelay: number; duration: number; strongMagnitude: number; weakMagnitude: number }): Promise<unknown>;
  reset?(): Promise<unknown>;
}

export interface RumbleDeps {
  /** The connected controllers (navigator.getGamepads()). */
  pads: () => ReadonlyArray<{ connected?: boolean; vibrationActuator?: ActuatorLike | null } | null>;
  /** navigator.vibrate, where there is one. */
  vibrate?: ((pattern: number) => boolean) | undefined;
  /** Whether the person plays by touch now (the phone in the hand is then the pad). */
  touch: () => boolean;
  /** A DualSense reached over WebHID (web/dualsense-hid.ts), when one was picked. */
  hid?: { readonly connected: boolean; rumble(strong: number, weak: number): void } | undefined;
}

/**
 * The setting "Vibration strength": what the console's strengths are multiplied by. The same five steps as chiaki-ng's
 * "rumble from haptics" intensity (gui/src/streamsession.cpp: very weak /5, weak /2, normal, strong *2, very strong *5).
 */
export const STRENGTHS = { 'very-weak': 0.2, weak: 0.5, normal: 1, strong: 2, 'very-strong': 5 } as const;
export type Strength = keyof typeof STRENGTHS;
export const parseStrength = (v: string | null | undefined): Strength => (v && Object.hasOwn(STRENGTHS, v) ? (v as Strength) : 'normal');
/** How long the "Test" button shakes, ms. */
export const TEST_MS = 400;

/** The longest effect Chrome plays; a held rumble is played again a little before it ends. */
export const PAD_EFFECT_MS = 5000;
const PAD_REFRESH_MS = 4500;
/** A phone's pulse: from this long for the weakest rumble... */
const PULSE_MIN_MS = 15;
/** ...to this long for the strongest. */
const PULSE_MAX_MS = 45;
export const PULSE_EVERY_MS = 120;
/** Below this (out of 255) a phone does not pulse: a faint rumble is felt on a pad, but a whole phone buzzing is too much. */
const PULSE_FLOOR = 24;

/** How long a phone pulses for a rumble of these strengths, ms (0: not at all). */
export function pulseMs(strong: number, weak: number): number {
  const level = Math.max(strong, weak);
  if (level < PULSE_FLOOR) return 0;
  return Math.round(PULSE_MIN_MS + ((PULSE_MAX_MS - PULSE_MIN_MS) * (level - PULSE_FLOOR)) / (255 - PULSE_FLOOR));
}

const realDeps = (): RumbleDeps => ({
  pads: () => (typeof navigator !== 'undefined' && navigator.getGamepads ? (Array.from(navigator.getGamepads()) as unknown as ReturnType<RumbleDeps['pads']>) : []),
  vibrate: typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function' ? (p) => navigator.vibrate(p) : undefined,
  touch: () => false,
});

export class Rumble {
  #deps: RumbleDeps;
  #enabled = true;
  #strong = 0;
  #weak = 0;
  #padTimer: ReturnType<typeof setTimeout> | null = null;
  #pulseTimer: ReturnType<typeof setTimeout> | null = null;
  #actuator: ActuatorLike | null = null;
  #phoneOn = false;
  #gain = 1;
  #testTimer: ReturnType<typeof setTimeout> | null = null;
  /** Rumble messages from the console since the page opened, and the strongest motor value among them (for measuring). */
  received = 0;
  strongest = 0;

  constructor(deps: Partial<RumbleDeps> = {}) {
    this.#deps = { ...realDeps(), ...deps };
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** The setting "Vibration". Turned off, whatever is shaking stops. */
  setEnabled(on: boolean): void {
    this.#enabled = on;
    if (!on) this.stop();
  }

  /** The setting "Vibration strength". */
  setStrength(strength: Strength): void {
    this.#gain = STRENGTHS[strength];
  }

  /** The console's new motor strengths, 0..255 each. */
  set(strong: number, weak: number): void {
    this.received++;
    this.strongest = Math.max(this.strongest, strong, weak);
    this.#apply(strong, weak);
  }

  /** The "Test" button: a short, clear shake on whatever would rumble now, without the console. */
  test(): void {
    if (!this.#enabled) return;
    if (this.#testTimer) clearTimeout(this.#testTimer);
    this.#apply(160, 160, false);
    this.#testTimer = setTimeout(() => {
      this.#testTimer = null;
      this.stop();
    }, TEST_MS);
  }

  #apply(strong: number, weak: number, scale = true): void {
    const g = scale ? this.#gain : 1;
    this.#strong = Math.min(255, Math.round(strong * g));
    this.#weak = Math.min(255, Math.round(weak * g));
    if (!this.#enabled) return;
    if (this.#strong === 0 && this.#weak === 0) return this.stop();
    const hid = this.#deps.hid;
    if (hid?.connected) hid.rumble(this.#strong, this.#weak);
    this.#playPad();
    if (this.#deps.touch() && this.#deps.vibrate) {
      // A pulse already going on carries the new strength from its next beat: changes come many times a second.
      if (!this.#pulseTimer) this.#pulse();
    } else this.#stopPhone();
  }

  /** Stop everything (a rumble of 0 0, the connection ended, the setting turned off). */
  stop(): void {
    this.#strong = this.#weak = 0;
    if (this.#deps.hid?.connected) this.#deps.hid.rumble(0, 0);
    if (this.#padTimer) clearTimeout(this.#padTimer);
    this.#padTimer = null;
    const actuator = this.#actuator;
    this.#actuator = null;
    if (actuator) {
      try {
        void (actuator.reset ? actuator.reset() : actuator.playEffect('dual-rumble', { startDelay: 0, duration: 0, strongMagnitude: 0, weakMagnitude: 0 })).catch(() => {});
      } catch {
        /* the pad went away */
      }
    }
    this.#stopPhone();
  }

  #playPad(): void {
    if (this.#padTimer) clearTimeout(this.#padTimer);
    this.#padTimer = null;
    const actuator = this.#deps.pads().find((p) => p && p.connected !== false && p.vibrationActuator)?.vibrationActuator ?? null;
    if (!actuator) return;
    this.#actuator = actuator;
    try {
      void actuator.playEffect('dual-rumble', { startDelay: 0, duration: PAD_EFFECT_MS, strongMagnitude: this.#strong / 255, weakMagnitude: this.#weak / 255 }).catch(() => {});
    } catch {
      return; // the pad went away
    }
    this.#padTimer = setTimeout(() => {
      this.#padTimer = null;
      if (this.#strong || this.#weak) this.#playPad();
    }, PAD_REFRESH_MS);
  }

  #pulse(): void {
    this.#pulseTimer = null;
    if (!this.#enabled || !this.#deps.touch() || !this.#deps.vibrate) return;
    const ms = pulseMs(this.#strong, this.#weak);
    if (ms > 0) {
      this.#deps.vibrate(ms);
      this.#phoneOn = true;
    }
    if (this.#strong || this.#weak) this.#pulseTimer = setTimeout(() => this.#pulse(), PULSE_EVERY_MS);
  }

  #stopPhone(): void {
    if (this.#pulseTimer) clearTimeout(this.#pulseTimer);
    this.#pulseTimer = null;
    if (this.#phoneOn) this.#deps.vibrate?.(0);
    this.#phoneOn = false;
  }
}
