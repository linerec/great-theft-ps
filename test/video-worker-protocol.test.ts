// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DisplayMeter } from '../src/bridge/playout.ts';
import { CODEC, decodeVideo, encodeVideo } from '../src/bridge/protocol.ts';
import { emptySample, mergeSamples, pushedBytes, pushMessage, readFromWorker } from '../web/video-worker-protocol.ts';

const header = { codec: CODEC.H264, key: true, frameId: 7, inputSeq: 3, ptsMs: 116.5 };

describe('a frame on its way to the picture worker', () => {
  it('is handed over, not copied: the worker reads the same bytes and the page has none left', () => {
    // As the bridge client has it: the frame's bytes are the tail of the message they came in.
    const sent = decodeVideo(encodeVideo(header, Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f])))!;
    assert.ok(sent.payload.byteOffset > 0, 'the bytes do not start at the beginning of their buffer');
    const { message, transfer } = pushMessage(sent.header, sent.payload);
    assert.deepEqual(transfer, [sent.payload.buffer], 'the buffer and nothing else is handed over');
    // What postMessage does with a transfer list, without a worker.
    const arrived = structuredClone(message, { transfer }) as typeof message;
    assert.equal(sent.payload.byteLength, 0, 'handed over: the page cannot read it any more');
    assert.equal(arrived.t, 'push');
    if (arrived.t !== 'push') return;
    assert.deepEqual(arrived.header, header);
    assert.deepEqual([...pushedBytes(arrived)], [0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]);
  });
});

describe('a message from the picture worker', () => {
  const sample = { ...emptySample(), shown: 15, gapMaxMs: 17.2 };
  const stats = { t: 'stats', sample, decoded: 100, dropped: 2, resyncs: 0, waiting: 1, gen: 3, delayMs: 12.5, intervalMs: 16.683, worstLateMs: 9 };
  const frame = { t: 'frame', header, at: 1_800_000_000_123.4, width: 1920, height: 1080, decoded: 100, dropped: 2 };

  it('is read when it is whole', () => {
    assert.deepEqual(readFromWorker(frame), frame);
    assert.deepEqual(readFromWorker(stats), stats);
    assert.deepEqual(readFromWorker({ t: 'keyframe' }), { t: 'keyframe' });
    assert.deepEqual(readFromWorker({ t: 'error', message: 'EncodingError: no' }), { t: 'error', message: 'EncodingError: no' });
  });

  it('is left out as a whole when a number in it is not one (it would stay in what the page shows)', () => {
    assert.equal(readFromWorker({ ...frame, at: NaN }), null);
    assert.equal(readFromWorker({ ...frame, at: '12' }), null);
    assert.equal(readFromWorker({ ...frame, decoded: -1 }), null);
    assert.equal(readFromWorker({ ...frame, header: { ...header, key: 1 } }), null);
    assert.equal(readFromWorker({ ...frame, header: undefined }), null);
    assert.equal(readFromWorker({ ...stats, delayMs: Infinity }), null);
    assert.equal(readFromWorker({ ...stats, sample: { ...sample, hitches: undefined } }), null);
    assert.equal(readFromWorker({ ...stats, gen: undefined }), null);
  });

  it('is nothing when it is something else', () => {
    for (const odd of [null, undefined, 3, 'frame', [], {}, { t: 'push' }, { t: 'error', message: '' }, { t: 'error' }]) assert.equal(readFromWorker(odd), null, JSON.stringify(odd));
  });

  it('carries nothing over that was not asked for', () => {
    assert.deepEqual(readFromWorker({ ...frame, extra: 1, header: { ...header, more: 2 } }), frame);
    assert.deepEqual(readFromWorker({ ...stats, sample: { ...sample, more: 2 } }), stats);
  });
});

describe('the windows of the display meter, joined', () => {
  it('adds what is counted and keeps the larger of what is "the most"', () => {
    const a = { shown: 15, hitches: 1, underruns: 2, skipped: 0, resyncs: 0, gapMaxMs: 48.1, lateMaxMs: 3, decodeMaxMs: 9, decodeQueueMax: 1 };
    const b = { shown: 14, hitches: 0, underruns: 1, skipped: 3, resyncs: 1, gapMaxMs: 17, lateMaxMs: 31.5, decodeMaxMs: 4, decodeQueueMax: 2 };
    assert.deepEqual(mergeSamples(a, b), { shown: 29, hitches: 1, underruns: 3, skipped: 3, resyncs: 1, gapMaxMs: 48.1, lateMaxMs: 31.5, decodeMaxMs: 9, decodeQueueMax: 2 });
    assert.deepEqual(mergeSamples(emptySample(), a), a);
  });

  it('knows every number the meter hands out (a new one must be added here too, or it would be lost on the way)', () => {
    const fromMeter = new DisplayMeter().take();
    assert.deepEqual(emptySample(), fromMeter);
    const ones = Object.fromEntries(Object.keys(fromMeter).map((k) => [k, 1])) as unknown as typeof fromMeter;
    assert.deepEqual(Object.keys(mergeSamples(ones, ones)).sort(), Object.keys(fromMeter).sort());
    const read = readFromWorker({ t: 'stats', sample: ones, decoded: 0, dropped: 0, resyncs: 0, waiting: 0, gen: 0, delayMs: 0, intervalMs: 0, worstLateMs: 0 });
    assert.deepEqual(read?.t === 'stats' && Object.keys(read.sample).sort(), Object.keys(fromMeter).sort());
  });
});
