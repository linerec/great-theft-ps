// SPDX-License-Identifier: AGPL-3.0-only
//
// Whether the page asks the console for HEVC (web/codec-choice.ts).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { codecChoice, codecToAsk, hevcBrokenHere, hevcName } from '../web/codec-choice.ts';

describe('choosing HEVC', () => {
  it('finds the name this browser decodes HEVC under: hev1 first, then hvc1, else none', async () => {
    const asked: string[] = [];
    const only = (yes: string[]) => async (c: { codec: string; codedWidth: number; codedHeight: number }) => (asked.push(`${c.codec} ${c.codedWidth}x${c.codedHeight}`), yes.includes(c.codec.slice(0, 4)));
    assert.equal(await hevcName(only(['hev1', 'hvc1'])), 'hev1');
    assert.deepEqual(asked, ['hev1.1.6.L153.90 1920x1080'], 'a stream like the console\'s 1080p one');
    assert.equal(await hevcName(only(['hvc1'])), 'hvc1');
    assert.equal(await hevcName(only([])), null);
    assert.equal(await hevcName(async () => { throw new Error('no'); }), null);
  });

  it('remembers a failure for the browser it happened in, until its user agent changes', () => {
    assert.equal(hevcBrokenHere('', 'Safari/18'), false);
    assert.equal(hevcBrokenHere('Safari/18', 'Safari/18'), true);
    assert.equal(hevcBrokenHere('Safari/18', 'Safari/19'), false, 'an update may have fixed it');
  });

  it('asks for HEVC only when chosen, decodable here and not found broken', () => {
    assert.equal(codecToAsk('hevc', 'hev1', false), 'hevc');
    assert.equal(codecToAsk('hevc', 'hvc1', false), 'hevc');
    assert.equal(codecToAsk('hevc', null, false), 'h264');
    assert.equal(codecToAsk('hevc', 'hev1', true), 'h264');
    assert.equal(codecToAsk('h264', 'hev1', false), 'h264');
  });
});

describe('codecChoice', () => {
  it('takes ?codec= before what was remembered, and only the two codecs', () => {
    assert.equal(codecChoice('hevc', ''), 'hevc');
    assert.equal(codecChoice('h264', 'hevc'), 'h264');
    assert.equal(codecChoice(null, 'hevc'), 'hevc');
    assert.equal(codecChoice('av1', ''), 'h264');
  });
});
