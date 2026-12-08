// SPDX-License-Identifier: AGPL-3.0-only
//
// Rumble on a PS5 controller (DualSense) plugged into this computer, written to the pad directly over WebHID.
//
// Why: Chrome and Edge do not rumble a DualSense through the Gamepad API. Chromium's device/gamepad has vibration only for
// the DUALSHOCK 4 (dualshock4_controller.cc, IsDualshock4: 054c:05c4 and 09cc), Xbox pads and a few HID-haptics pads;
// a DualSense (054c:0ce6, Edge 054c:0df2) is known by id but has no vibration path on Windows or macOS (read at
// Chromium main, 2026-12-07). So `vibrationActuator.playEffect` does nothing on it, which is what a player with a PS5
// pad on a PC reported. WebHID (Chrome and Edge on a computer) lets the page send the pad's own output report, once the
// player has picked the pad in the browser's chooser.
//
// The report is the one chiaki-ng sends for rumble (gui/src/controllermanager.cpp, Controller::SetDualSenseRumble, through
// SDL's DualSense driver, whose DS5EffectsState_t gives the layout): 47 bytes after report id 0x02 on USB,
//   [0] enable bits 1: 0x02 (and 0x01 "rumble emulation" on firmware before 2.24)
//   [1] enable bits 2: 0x40 (motor power level byte below is valid)
//   [2] right motor (the weak, high one)   [3] left motor (the strong, low one)
//   [36] motor power reduction (0: full)
//   [38] enable bits 3: 0x04 ("improved rumble emulation", firmware 2.24 and later, and when the firmware is unknown)
// On firmware before 2.24 the values are halved, as SDL and chiaki-ng do. Nothing else (lights, triggers, sound) is set:
// fields whose enable bit is clear are left as they are.
//
// USB only. Over Bluetooth the same thing needs report 0x31, and the first such report switches the pad to its full
// input report, which the browser's own gamepad reading does not understand: the buttons would stop working in the page.
//
// STATUS: the report bytes are checked against chiaki-ng / SDL in test/dualsense-hid.test.ts; on a real DualSense it has
// not been felt yet (there was no pad at the computer used for this work).

export const SONY_VENDOR = 0x054c;
export const DUALSENSE_PRODUCTS = [0x0ce6, 0x0df2] as const;
export const USB_EFFECTS_REPORT = 0x02;
const BT_INPUT_REPORT = 0x31;
const FIRMWARE_INFO_REPORT = 0x20;
/** From this firmware on, the pad wants "improved rumble emulation" (SDL, chiaki-ng). */
export const FIRMWARE_IMPROVED_RUMBLE = 0x0224;
const EFFECTS_LENGTH = 47;

/** The 47 bytes after report id 0x02 that set the two motors (0..255 each). firmware 0: not known. */
export function rumbleReport(strong: number, weak: number, firmware: number): Uint8Array {
  const e = new Uint8Array(EFFECTS_LENGTH);
  const s = Math.max(0, Math.min(255, Math.round(strong)));
  const w = Math.max(0, Math.min(255, Math.round(weak)));
  const old = firmware !== 0 && firmware < FIRMWARE_IMPROVED_RUMBLE;
  e[0] = 0x02 | (old ? 0x01 : 0);
  e[1] = 0x40;
  e[3] = old ? s >> 1 : s;
  e[2] = old ? w >> 1 : w;
  e[36] = 0x00;
  e[38] = old ? 0 : 0x04;
  return e;
}

/** Whether a Gamepad API id is a DualSense (Chrome: "... (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)"). */
export function isDualSenseId(id: string): boolean {
  const s = id.toLowerCase();
  return /dualsense/.test(s) || (/054c/.test(s) && DUALSENSE_PRODUCTS.some((p) => s.includes(p.toString(16).padStart(4, '0'))));
}

/** The firmware version in feature report 0x20 (bytes 44 and 45 counting the report id, as SDL reads them). */
export function firmwareFrom(report: DataView): number {
  // Chrome hands the report with its id first; be sure, because the offsets count it.
  const base = report.byteLength > 0 && report.getUint8(0) === FIRMWARE_INFO_REPORT ? 0 : -1;
  if (report.byteLength < base + 46) return 0;
  return report.getUint8(base + 44) | (report.getUint8(base + 45) << 8);
}

/** The parts of a WebHID device used here. */
export interface HidDeviceLike {
  vendorId: number;
  productId: number;
  opened: boolean;
  collections: ReadonlyArray<{ inputReports?: ReadonlyArray<{ reportId?: number }>; outputReports?: ReadonlyArray<{ reportId?: number }> }>;
  open(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
  receiveFeatureReport(reportId: number): Promise<DataView>;
}
export interface HidLike {
  getDevices(): Promise<HidDeviceLike[]>;
  requestDevice(o: { filters: { vendorId: number; productId: number }[] }): Promise<HidDeviceLike[]>;
  addEventListener(type: 'disconnect', fn: (e: { device: HidDeviceLike }) => void): void;
}

const isDualSense = (d: HidDeviceLike): boolean => d.vendorId === SONY_VENDOR && (DUALSENSE_PRODUCTS as readonly number[]).includes(d.productId);
/** Over Bluetooth the pad's descriptor has the full input report 0x31; over USB it has output report 0x02 and no 0x31. */
export const isUsb = (d: HidDeviceLike): boolean =>
  d.collections.some((c) => c.outputReports?.some((r) => r.reportId === USB_EFFECTS_REPORT)) && !d.collections.some((c) => c.inputReports?.some((r) => r.reportId === BT_INPUT_REPORT));

const browserHid = (): HidLike | null => {
  const nav = typeof navigator !== 'undefined' ? (navigator as unknown as { hid?: HidLike }) : undefined;
  return nav?.hid ?? null;
};

export type PickResult = 'usb' | 'bluetooth' | 'none' | 'failed';

export class DualSenseHid {
  #hid: HidLike | null;
  #device: HidDeviceLike | null = null;
  #firmware = 0;
  #want: [number, number] | null = null;
  #sending = false;
  #last = '';
  onChange: () => void = () => {};

  constructor(hid: HidLike | null = browserHid()) {
    this.#hid = hid;
    hid?.addEventListener('disconnect', (e) => {
      if (e.device !== this.#device) return;
      this.#device = null;
      this.#last = '';
      this.onChange();
    });
  }

  /** WebHID is there (Chrome or Edge on a computer, over HTTPS). */
  get available(): boolean {
    return this.#hid !== null;
  }
  get connected(): boolean {
    return this.#device !== null;
  }

  /** A pad picked on an earlier visit is allowed without asking again: take it if it is plugged in by USB. */
  async restore(): Promise<boolean> {
    if (!this.#hid) return false;
    const devices = await this.#hid.getDevices().catch(() => []);
    const pad = devices.find((d) => isDualSense(d) && isUsb(d));
    return pad ? this.#use(pad) : false;
  }

  /** Ask the player to pick the pad (needs a click: the browser shows its chooser). */
  async pick(): Promise<PickResult> {
    if (!this.#hid) return 'failed';
    let devices: HidDeviceLike[];
    try {
      devices = await this.#hid.requestDevice({ filters: DUALSENSE_PRODUCTS.map((productId) => ({ vendorId: SONY_VENDOR, productId })) });
    } catch {
      return 'failed';
    }
    const pads = devices.filter(isDualSense);
    if (pads.length === 0) return 'none';
    const usb = pads.find(isUsb);
    if (!usb) return 'bluetooth';
    return (await this.#use(usb)) ? 'usb' : 'failed';
  }

  /** Set the motors (0..255). Sends are kept in order; while one is on its way only the newest value waits. */
  rumble(strong: number, weak: number): void {
    if (!this.#device) return;
    this.#want = [strong, weak];
    if (!this.#sending) void this.#flush();
  }

  async #flush(): Promise<void> {
    this.#sending = true;
    while (this.#want && this.#device) {
      const [s, w] = this.#want;
      this.#want = null;
      const key = `${s},${w}`;
      if (key === this.#last) continue;
      try {
        await this.#device.sendReport(USB_EFFECTS_REPORT, rumbleReport(s, w, this.#firmware) as Uint8Array<ArrayBuffer>);
        this.#last = key;
      } catch {
        /* unplugged: the disconnect event drops it */
      }
    }
    this.#sending = false;
  }

  async #use(device: HidDeviceLike): Promise<boolean> {
    try {
      if (!device.opened) await device.open();
    } catch {
      return false;
    }
    this.#firmware = await device.receiveFeatureReport(FIRMWARE_INFO_REPORT).then(firmwareFrom, () => 0);
    this.#device = device;
    this.#last = '';
    this.onChange();
    return true;
  }
}
