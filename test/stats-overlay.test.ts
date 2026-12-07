// SPDX-License-Identifier: AGPL-3.0-only
//
// The stream's numbers over the picture (web/stats-overlay.ts): the lines it shows, the codec names, the hardware check
// asked once per codec, and the console leg's counters the bridge adds to its once-a-second stats (server.ts).

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { StreamResearch } from '../src/bridge/ps5-link.ts';
import { consoleCounters } from '../src/bridge/server.ts';
import { codecName, HardwareDecode, overlayLines, type OverlaySnapshot } from '../web/stats-overlay.ts';

afterEach(() => setLang('en'));

const snap = (over: Partial<OverlaySnapshot> = {}): OverlaySnapshot => ({
  width: 1920, height: 1080, fpsShown: 59, fpsIn: 60, kbps: 14800, codec: 'avc1.640032', hardware: true,
  decodeMs: 3.24, decodeMaxMs: 11.6, delayMs: 18.4, skipped: 1, hitches: 0, skippedTotal: 12, hitchesTotal: 3,
  rttMs: 4.6, transport: 'udp', resent: 7, givenUp: 1, partsLost: 1, bridgeDropped: 0,
  console: { framesLost: 2, fecRecovered: 5, idrRequests: 1, unitsLost: 3, unitsReceived: 997 },
  ...over,
});

describe('the lines of the stream numbers', () => {
  it('says size, frame rates, decoder, decode time, pacing, skips, rate, the way to the page and the console leg', () => {
    assert.deepEqual(overlayLines(snap()), [
      '1920×1080 · 59 fps shown, 60 received',
      'H.264 High 5.0 · decoded by the graphics card: Yes',
      'Decode 3.2 ms (slowest 12) · pacing +18 ms',
      'Skipped 1, hitches 0 this second · 12, 3 in all',
      '14800 kbps · round trip 5 ms · UDP',
      'To this page: sent again 7, given up 1, pictures lost 1, left out 0',
      'From the PS5: packets lost 3 (0.30%), frames lost 2, repaired 5, key frames asked 1',
    ]);
  });

  it('leaves out what is not known yet, and the console line without a console', () => {
    const lines = overlayLines(snap({ width: 0, codec: '', transport: 'tcp', rttMs: 0, console: null, bridgeDropped: 4 }));
    assert.equal(lines[0], '59 fps shown, 60 received');
    assert.ok(!lines.some((l) => l.includes('graphics card')));
    assert.ok(lines.includes('To this page: left out 4'));
    assert.ok(lines.some((l) => l.endsWith('round trip - ms · TCP')));
    assert.ok(!lines.some((l) => l.startsWith('From the PS5')));
    assert.match(overlayLines(snap({ hardware: null }))[1]!, /Checking$/);
    assert.match(overlayLines(snap({ hardware: false }))[1]!, /: No$/);
  });

  it('is said in Korean on a Korean page', () => {
    setLang('ko');
    const lines = overlayLines(snap());
    assert.match(lines[0]!, /표시 59 fps/);
    assert.match(lines[1]!, /그래픽카드 디코딩: 예/);
  });

  it('names codecs briefly', () => {
    assert.equal(codecName('avc1.42001f'), 'H.264 Baseline 3.1');
    assert.equal(codecName('avc1.4d0028'), 'H.264 Main 4.0');
    assert.equal(codecName('hev1.1.6.L153.B0'), 'HEVC Main');
    assert.equal(codecName('hvc1.2.4.L120.B0'), 'HEVC Main 10');
    assert.equal(codecName('vp09.00.10.08'), 'vp09.00.10.08');
  });
});

describe('whether the graphics card decodes', () => {
  it('asks the browser once per codec, with prefer-hardware, and gives null when it cannot tell', async () => {
    const asked: unknown[] = [];
    const hw = new HardwareDecode(async (config) => (asked.push(config), config.codec.startsWith('avc1') ? true : null));
    assert.equal(await hw.ask('avc1.640032'), true);
    assert.equal(await hw.ask('avc1.640032'), true);
    assert.equal(await hw.ask('hev1.1.6.L153.B0'), null);
    assert.deepEqual(asked, [{ codec: 'avc1.640032', hardwareAcceleration: 'prefer-hardware' }, { codec: 'hev1.1.6.L153.B0', hardwareAcceleration: 'prefer-hardware' }]);
    const failing = new HardwareDecode(async () => {
      throw new Error('no');
    });
    assert.equal(await failing.ask('avc1.640032'), null);
  });
});

describe('the console leg in the bridge\'s stats', () => {
  it('is the running stream\'s totals, and nothing before or after one', () => {
    const research = new StreamResearch();
    assert.deepEqual(consoleCounters(undefined), {});
    assert.deepEqual(consoleCounters(research), {});
    const stats = research.begin({ width: 1280, height: 720, maxFps: 60, bitrateKbps: 8000, codec: 'h264' });
    research.state = 'streaming';
    stats.frame(1000, { keyFrame: false, fecRecovered: true, framesLost: 2 });
    stats.idrRequest();
    assert.deepEqual(consoleCounters(research), { console: { framesLost: 2, fecRecovered: 1, idrRequests: 1, corruptReports: 0, unitsLost: 0, unitsReceived: 0 } });
    research.state = 'ended';
    assert.deepEqual(consoleCounters(research), {});
  });
});
