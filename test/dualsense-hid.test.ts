// SPDX-License-Identifier: AGPL-3.0-only
//
// Rumble on a PS5 controller over WebHID (web/dualsense-hid.ts): the report bytes as chiaki-ng / SDL write them, which
// pad is taken, and that sends stay in order with only the newest waiting.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DualSenseHid, firmwareFrom, isDualSenseId, isUsb, rumbleReport, type HidDeviceLike, type HidLike } from '../web/dualsense-hid.ts';
import { Rumble } from '../web/rumble.ts';

const usbCollections = [{ inputReports: [{ reportId: 0x01 }], outputReports: [{ reportId: 0x02 }] }];
const btCollections = [{ inputReports: [{ reportId: 0x01 }, { reportId: 0x31 }], outputReports: [{ reportId: 0x31 }] }];

function fakeDevice(o: { productId?: number; collections?: HidDeviceLike['collections']; firmware?: number; slow?: boolean } = {}) {
  const sent: Array<{ id: number; data: Uint8Array }> = [];
  let release: (() => void) | null = null;
  const d: HidDeviceLike & { sent: typeof sent; release: () => void } = {
    vendorId: 0x054c,
    productId: o.productId ?? 0x0ce6,
    opened: false,
    collections: o.collections ?? usbCollections,
    async open() {
      d.opened = true;
    },
    async sendReport(id, data) {
      sent.push({ id, data: new Uint8Array(data as ArrayBuffer) });
      if (o.slow) await new Promise<void>((r) => (release = r));
    },
    async receiveFeatureReport(id) {
      const b = new Uint8Array(64);
      b[0] = id;
      b[44] = (o.firmware ?? 0x0630) & 0xff;
      b[45] = (o.firmware ?? 0x0630) >> 8;
      return new DataView(b.buffer);
    },
    sent,
    release: () => release?.(),
  };
  return d;
}
const fakeHid = (devices: HidDeviceLike[], picked: HidDeviceLike[] = devices): HidLike & { drop: (d: HidDeviceLike) => void } => {
  let onDisconnect: ((e: { device: HidDeviceLike }) => void) | null = null;
  return {
    getDevices: async () => devices,
    requestDevice: async () => picked,
    addEventListener: (_t, fn) => (onDisconnect = fn),
    drop: (device) => onDisconnect?.({ device }),
  };
};
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('the DualSense rumble report', () => {
  it('on current firmware: improved rumble emulation, both motors as they are (chiaki-ng SetDualSenseRumble)', () => {
    const e = rumbleReport(200, 30, 0x0630);
    assert.equal(e.length, 47, 'report 0x02 on USB carries 47 bytes');
    assert.equal(e[0], 0x02, 'enable bits 1: only the haptics bit');
    assert.equal(e[1], 0x40, 'enable bits 2: the motor power byte counts');
    assert.equal(e[3], 200, 'left motor = the strong one');
    assert.equal(e[2], 30, 'right motor = the weak one');
    assert.equal(e[36], 0, 'full motor power');
    assert.equal(e[38], 0x04, 'enable bits 3: improved rumble emulation');
    assert.equal(e.reduce((n, b, i) => n + (b && ![0, 1, 2, 3, 38].includes(i) ? 1 : 0), 0), 0, 'nothing else (lights, triggers) is touched');
  });

  it('on firmware before 2.24: the old rumble bit and half strength; unknown firmware counts as new', () => {
    const e = rumbleReport(200, 31, 0x0223);
    assert.deepEqual([e[0], e[3], e[2], e[38]], [0x03, 100, 15, 0]);
    assert.equal(rumbleReport(10, 10, 0)[38], 0x04);
    assert.deepEqual([...rumbleReport(999, -5, 0x0630).subarray(2, 4)], [0, 255], 'clamped to 0..255');
  });

  it('reads the firmware where SDL does, with or without the report id in front', () => {
    const withId = new Uint8Array(64);
    withId[0] = 0x20;
    withId[44] = 0x24;
    withId[45] = 0x02;
    assert.equal(firmwareFrom(new DataView(withId.buffer)), 0x0224);
    assert.equal(firmwareFrom(new DataView(withId.buffer, 1)), 0x0224);
    assert.equal(firmwareFrom(new DataView(new ArrayBuffer(10))), 0, 'too short: unknown');
  });

  it('knows a DualSense by its Gamepad API id and USB from Bluetooth by the descriptor', () => {
    assert.ok(isDualSenseId('DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)'));
    assert.ok(isDualSenseId('054c-0df2-DualSense Edge'));
    assert.ok(!isDualSenseId('Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 09cc)'), 'a DUALSHOCK 4 rumbles by itself');
    assert.ok(isUsb(fakeDevice()));
    assert.ok(!isUsb(fakeDevice({ collections: btCollections })));
  });
});

describe('the DualSense over WebHID', () => {
  it('takes a pad allowed before, reads its firmware and sends rumble to it; the same value is not sent twice', async () => {
    const pad = fakeDevice({ firmware: 0x0223 });
    const ds = new DualSenseHid(fakeHid([pad]));
    assert.equal(await ds.restore(), true);
    assert.ok(pad.opened && ds.connected);
    ds.rumble(100, 100);
    await tick();
    ds.rumble(100, 100);
    await tick();
    assert.equal(pad.sent.length, 1);
    assert.equal(pad.sent[0]!.id, 0x02);
    assert.equal(pad.sent[0]!.data[3], 50, 'old firmware: half');
  });

  it('while a report is on its way only the newest value waits', async () => {
    const pad = fakeDevice({ slow: true });
    const ds = new DualSenseHid(fakeHid([pad]));
    await ds.restore();
    ds.rumble(10, 10);
    ds.rumble(20, 20);
    ds.rumble(30, 30);
    await tick();
    assert.equal(pad.sent.length, 1);
    pad.release();
    await tick();
    await tick();
    assert.deepEqual(pad.sent.map((s) => s.data[3]), [10, 30]);
  });

  it('says why a picked pad cannot be used, and forgets a pad that is unplugged', async () => {
    assert.equal(await new DualSenseHid(fakeHid([], [fakeDevice({ collections: btCollections })])).pick(), 'bluetooth');
    assert.equal(await new DualSenseHid(fakeHid([], [])).pick(), 'none');
    assert.equal(await new DualSenseHid(null).pick(), 'failed');
    const pad = fakeDevice();
    const hid = fakeHid([], [pad]);
    const ds = new DualSenseHid(hid);
    let changes = 0;
    ds.onChange = () => changes++;
    assert.equal(await ds.pick(), 'usb');
    hid.drop(pad);
    assert.equal(ds.connected, false);
    assert.equal(changes, 2);
  });
});

describe('the page rumble with a DualSense, the strength and the test', () => {
  it('sends the console rumble to the DualSense, scaled by the strength, and 0 0 when it stops', () => {
    const got: Array<[number, number]> = [];
    const r = new Rumble({ pads: () => [], touch: () => false, hid: { connected: true, rumble: (s, w) => got.push([s, w]) } });
    r.set(27, 27);
    r.setStrength('strong');
    r.set(27, 27);
    r.setStrength('very-strong');
    r.set(100, 100);
    r.set(0, 0);
    assert.deepEqual(got, [[27, 27], [54, 54], [255, 255], [0, 0]]);
    assert.equal(r.strongest, 100, 'the counters keep what the console sent');
  });

  it('the test shakes clearly whatever the strength, then stops; not when vibration is off', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const got: Array<[number, number]> = [];
    const r = new Rumble({ pads: () => [], touch: () => false, hid: { connected: true, rumble: (s, w) => got.push([s, w]) } });
    r.setStrength('very-weak');
    r.test();
    assert.deepEqual(got, [[160, 160]]);
    t.mock.timers.tick(400);
    assert.deepEqual(got.at(-1), [0, 0]);
    r.setEnabled(false);
    got.length = 0;
    r.test();
    assert.deepEqual(got, []);
    assert.equal(r.received, 0, 'a test is not counted as the console rumble');
  });
});
