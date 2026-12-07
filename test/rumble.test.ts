// SPDX-License-Identifier: AGPL-3.0-only
//
// The console's rumble on its way to a pad: read from the Takion data message (as chiaki-ng reads it), sent to the page
// (MSG.RUMBLE), and played there (web/rumble.ts) on a controller or, while playing by touch, on the phone.

import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TAKION_MESSAGE_DATA_TYPE } from '../src/console/takion.ts';
import { parseRumble, takionTransport } from '../src/console/takion-transport.ts';
import { decodeRumble, encodeRumble, MSG } from '../src/bridge/protocol.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { FakeLink } from './support/fake-link.ts';
import { PAD_EFFECT_MS, PULSE_EVERY_MS, pulseMs, Rumble, type ActuatorLike } from '../web/rumble.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bridges: Bridge[] = [];
after(async () => {
  for (const b of bridges) await b.close();
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the rumble message from the console', () => {
  it('reads byte 1 as the strong (left) motor and byte 2 as the weak (right) one, like chiaki-ng', () => {
    assert.deepEqual(parseRumble(Uint8Array.of(0x00, 200, 30)), { left: 200, right: 30 });
    assert.deepEqual(parseRumble(Uint8Array.of(0x05, 0, 0, 9, 9)), { left: 0, right: 0 }, 'longer messages: the first three bytes count');
    assert.equal(parseRumble(Uint8Array.of(0, 1)), null, 'too short (chiaki-ng logs and drops it)');
  });

  it('is passed on by the real transport; trigger effects and pad info only as counts', () => {
    const transport = takionTransport({ host: '127.0.0.1', protocolVersion: 12 });
    const got: Array<[number, number]> = [];
    const other: string[] = [];
    transport.events.onRumble = (l, r) => got.push([l, r]);
    transport.events.onPadData = (kind) => other.push(kind);
    transport.takion.events.onData!(TAKION_MESSAGE_DATA_TYPE.RUMBLE, Uint8Array.of(0, 128, 255));
    transport.takion.events.onData!(TAKION_MESSAGE_DATA_TYPE.TRIGGER_EFFECTS, new Uint8Array(25));
    transport.takion.events.onData!(TAKION_MESSAGE_DATA_TYPE.PAD_INFO, new Uint8Array(8));
    transport.takion.events.onData!(TAKION_MESSAGE_DATA_TYPE.RUMBLE, Uint8Array.of(0));
    assert.deepEqual(got, [[128, 255]]);
    assert.deepEqual(other, ['triggerEffects', 'padInfo']);
  });
});

describe('the rumble message to the page', () => {
  it('is a type byte and the two strengths', () => {
    const bytes = encodeRumble(255, 7);
    assert.deepEqual([...bytes], [MSG.RUMBLE, 255, 7]);
    assert.deepEqual(decodeRumble(bytes), { strong: 255, weak: 7 });
    assert.deepEqual([...encodeRumble(300, -4)], [MSG.RUMBLE, 255, 0], 'kept in range');
    assert.equal(decodeRumble(Uint8Array.of(MSG.RUMBLE, 1)), null);
    assert.equal(decodeRumble(Uint8Array.of(MSG.PONG, 1, 2)), null);
  });

  it('goes from the link to the page over the WebSocket', async () => {
    let link!: FakeLink;
    const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, createLink: () => (link = new FakeLink()) });
    bridges.push(bridge);
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`);
    ws.binaryType = 'arraybuffer';
    let ready = false;
    const got: Array<{ strong: number; weak: number }> = [];
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') return void (ready ||= JSON.parse(e.data).type === 'ready');
      const r = decodeRumble(new Uint8Array(e.data as ArrayBuffer));
      if (r) got.push(r);
    };
    await new Promise<void>((resolve, reject) => ((ws.onopen = () => resolve()), (ws.onerror = () => reject(new Error('ws error')))));
    ws.send(JSON.stringify({ type: 'hello', client: 'test' }));
    for (let i = 0; i < 100 && !ready; i++) await sleep(10);
    link.rumble(180, 40);
    link.rumble(0, 0);
    for (let i = 0; i < 100 && got.length < 2; i++) await sleep(10);
    assert.deepEqual(got, [{ strong: 180, weak: 40 }, { strong: 0, weak: 0 }]);
    ws.close();
  });
});

describe('playing the rumble in the page', () => {
  const rig = (test: TestContext, o: { touch?: boolean; pad?: boolean; vibrate?: boolean } = {}) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const effects: Array<{ strong: number; weak: number; duration: number } | 'reset'> = [];
    const actuator: ActuatorLike = {
      playEffect: async (_type, p) => void effects.push({ strong: p.strongMagnitude, weak: p.weakMagnitude, duration: p.duration }),
      reset: async () => void effects.push('reset'),
    };
    const pulses: number[] = [];
    let touch = o.touch ?? false;
    const rumble = new Rumble({
      pads: () => (o.pad === false ? [] : [null, { connected: true, vibrationActuator: actuator }]),
      vibrate: o.vibrate === false ? undefined : (ms) => (pulses.push(ms), true),
      touch: () => touch,
    });
    return { rumble, effects, pulses, setTouch: (on: boolean) => (touch = on), tick: (ms: number) => test.mock.timers.tick(ms) };
  };

  it('counts what the console sent and the strongest motor, also with vibration off (for measuring a real console)', (test) => {
    const r = rig(test);
    r.rumble.setEnabled(false);
    r.rumble.set(40, 200);
    r.rumble.set(0, 0);
    assert.equal(r.rumble.received, 2);
    assert.equal(r.rumble.strongest, 200);
    assert.deepEqual(r.effects, [], 'nothing shakes while it is off');
  });

  it('plays both motors on a connected controller, again before its 5 s effect runs out, and stops on 0 0', (test) => {
    const r = rig(test);
    r.rumble.set(255, 51);
    assert.deepEqual(r.effects, [{ strong: 1, weak: 0.2, duration: PAD_EFFECT_MS }]);
    r.tick(4600);
    assert.equal(r.effects.length, 2, 'a held rumble is played again');
    r.rumble.set(0, 0);
    assert.equal(r.effects.at(-1), 'reset');
    r.tick(10_000);
    assert.equal(r.effects.length, 3, 'nothing after the stop');
    assert.deepEqual(r.pulses, [], 'the phone is not the pad when not playing by touch');
  });

  it('pulses the phone while playing by touch: longer for stronger, no more often than every 120 ms', (test) => {
    const r = rig(test, { touch: true, pad: false });
    r.rumble.set(255, 0);
    r.rumble.set(250, 0);
    r.rumble.set(255, 0);
    assert.deepEqual(r.pulses, [45], 'changes within a pulse do not add pulses');
    r.tick(PULSE_EVERY_MS);
    assert.deepEqual(r.pulses, [45, 45]);
    r.rumble.set(60, 10);
    r.tick(PULSE_EVERY_MS);
    assert.equal(r.pulses.at(-1), pulseMs(60, 10));
    assert.ok(pulseMs(60, 10) < 45 && pulseMs(60, 10) >= 15);
    r.rumble.set(0, 0);
    assert.equal(r.pulses.at(-1), 0, 'stopped at once');
    const n = r.pulses.length;
    r.tick(1000);
    assert.equal(r.pulses.length, n);
    assert.equal(pulseMs(10, 10), 0, 'a faint rumble does not buzz a whole phone');
  });

  it('does nothing when the setting is off, and stops what is going on when it is turned off', (test) => {
    const r = rig(test, { touch: true });
    r.rumble.setEnabled(false);
    r.rumble.set(200, 200);
    assert.deepEqual(r.effects, []);
    assert.deepEqual(r.pulses, []);
    r.rumble.setEnabled(true);
    r.rumble.set(200, 200);
    assert.equal(r.effects.length, 1);
    r.rumble.setEnabled(false);
    assert.equal(r.effects.at(-1), 'reset');
    assert.equal(r.pulses.at(-1), 0);
  });

  it('is quiet without a controller and without a vibrator (an iPhone)', (test) => {
    const r = rig(test, { touch: true, pad: false, vibrate: false });
    r.rumble.set(255, 255);
    r.tick(1000);
    r.rumble.stop();
    assert.deepEqual(r.effects, []);
    assert.deepEqual(r.pulses, []);
  });
});
