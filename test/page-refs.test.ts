// SPDX-License-Identifier: AGPL-3.0-only
//
// Which frames the page can decode after the bridge left some out, and what the console is told (src/bridge/page-refs.ts).
// Everything here is the rule worked through by hand: no console and no decoder is asked.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  describePageRecovery, emptyPageRecovery, GapMeter, PAGE_RECOVERY_TIMEOUT_MS, PAGE_REF_FRAMES, PageRefs, type PageFrame,
} from '../src/bridge/page-refs.ts';

const key = (index: number): PageFrame => ({ index, ref: null, key: true });
/** A frame that builds on `ref` (the frame before it when not given). */
const p = (index: number, ref: number = (index - 1) & 0xffff): PageFrame => ({ index, ref, key: false });
const unknown = (index: number): PageFrame => ({ index, ref: null, key: false });

/** A page that was sent a key frame and then every frame up to `last`. */
function pageWith(first: number, last: number, o?: { timeoutMs?: number }): PageRefs {
  const refs = new PageRefs(o);
  refs.sent(key(first));
  for (let i = first + 1; i <= last; i++) refs.sent(p(i));
  return refs;
}

describe('page references: what may be sent', () => {
  it('sends a stream in which nothing is left out, and keeps the last 16 frames the page was sent', () => {
    const refs = new PageRefs();
    assert.equal(refs.usable(p(1)), false, 'before anything was sent nothing can be built on');
    assert.equal(refs.usable(key(0)), true);
    refs.sent(key(0));
    for (let i = 1; i <= 40; i++) {
      assert.equal(refs.usable(p(i)), true, `frame ${i}`);
      refs.sent(p(i));
    }
    assert.equal(refs.waiting, false);
    assert.equal(refs.has.length, PAGE_REF_FRAMES);
    assert.deepEqual([refs.has[0], refs.has.at(-1)], [25, 40]);
    assert.equal(refs.usable(p(41, 25)), true, 'the oldest frame still kept');
    assert.equal(refs.usable(p(41, 24)), false, 'one further back is not known to be there');
  });

  it('does not send a frame that builds on one the page was not sent', () => {
    const refs = pageWith(0, 9);
    assert.deepEqual(refs.leftOut(p(10), 0), { report: { start: 10, end: 10 }, keyframe: false });
    assert.equal(refs.usable(p(11)), false, 'builds on 10, which the page does not have');
    assert.equal(refs.usable(p(11, 9)), true, 'builds on 9, which it has');
    assert.equal(refs.usable(p(11, 3)), true, 'any frame the page has will do');
  });

  it('after a key frame nothing older is built on', () => {
    const refs = pageWith(0, 9);
    refs.sent(key(10));
    assert.deepEqual([...refs.has], [10]);
    assert.equal(refs.usable(p(11)), true);
    assert.equal(refs.usable(p(11, 9)), false, 'the decoder started afresh with the key frame');
  });

  it('sends a frame of unknown reference only while nothing was left out', () => {
    const refs = pageWith(0, 5);
    assert.equal(refs.usable(unknown(6)), true, 'as the bridge always did: it follows the frame before it');
    refs.sent(unknown(6));
    refs.leftOut(p(7), 0);
    assert.equal(refs.usable(unknown(8)), false, 'it may well build on the frame left out');
    assert.equal(new PageRefs().usable(unknown(1)), false, 'and not on a page that has nothing');
  });
});

describe('page references: what the console is told', () => {
  it('reports one growing range, leaves out what the console made before it knew, and resumes on the first frame built on one the page has', () => {
    const refs = pageWith(0, 99);
    // Frame 100 is left out (too much was waiting). The console has already made 101 and 102 on top of it.
    assert.deepEqual(refs.leftOut(p(100), 1000), { report: { start: 100, end: 100 }, keyframe: false });
    assert.equal(refs.waiting, true);
    assert.equal(refs.usable(p(101)), false);
    assert.deepEqual(refs.leftOut(p(101), 1016), { report: { start: 100, end: 101 }, keyframe: false }, 'the page did not get 101 either');
    assert.equal(refs.usable(p(102)), false);
    assert.deepEqual(refs.leftOut(p(102), 1033), { report: { start: 100, end: 102 }, keyframe: false });
    // The report has arrived: 103 builds on 99.
    assert.equal(refs.usable(p(103, 99)), true);
    refs.sent(p(103, 99));
    assert.equal(refs.waiting, false);
    assert.equal(refs.usable(p(104)), true, 'and the stream goes on from there');
    assert.equal(refs.usable(p(104, 102)), false, 'a frame that was left out stays missing');
    refs.sent(p(104));
    // The next time starts a range of its own.
    assert.deepEqual(refs.leftOut(p(105), 2000), { report: { start: 105, end: 105 }, keyframe: false });
  });

  it('counts across the wrap from 65535 to 0', () => {
    const refs = pageWith(65520, 65534);
    assert.deepEqual(refs.leftOut(p(65535), 0), { report: { start: 65535, end: 65535 }, keyframe: false });
    assert.equal(refs.usable(p(0, 65535)), false);
    assert.deepEqual(refs.leftOut(p(0, 65535), 16), { report: { start: 65535, end: 0 }, keyframe: false }, 'two frames: the start is above the end, as the video receiver sends it');
    assert.deepEqual(refs.leftOut(p(1, 0), 33), { report: { start: 65535, end: 1 }, keyframe: false });
    assert.equal(refs.usable(p(2, 65534)), true, 'frame 2 builds on the last frame before the wrap');
    refs.sent(p(2, 65534));
    assert.equal(refs.usable(p(3, 2)), true);
    assert.equal(refs.usable(p(3, 0)), false);
    assert.deepEqual([refs.has.at(-2), refs.has.at(-1)], [65534, 2]);
  });

  it('a frame the bridge never got is inside the range all the same', () => {
    const refs = pageWith(0, 9);
    refs.leftOut(p(10), 0);
    // 11 and 12 were lost before the bridge; 13 comes and builds on 12.
    assert.deepEqual(refs.leftOut(p(13), 50), { report: { start: 10, end: 13 }, keyframe: false });
  });

  it('a key frame ends the wait whatever was left out', () => {
    const refs = pageWith(0, 9);
    refs.leftOut(p(10), 0);
    refs.leftOut(p(11), 16);
    assert.equal(refs.usable(key(12)), true);
    refs.sent(key(12));
    assert.equal(refs.waiting, false);
    assert.deepEqual([...refs.has], [12]);
    assert.equal(refs.usable(p(13)), true);
  });

  it('a key frame that is left out itself can only be mended by another one', () => {
    const refs = pageWith(0, 9);
    assert.deepEqual(refs.leftOut(key(10), 0), { report: null, keyframe: true }, 'the console began afresh with it: nothing older is built on');
    assert.equal(refs.usable(p(11, 9)), false);
    assert.equal(refs.usable(key(12)), true);
  });

  it('asks for a key frame at once when a frame does not say what it builds on', () => {
    const refs = pageWith(0, 9);
    assert.deepEqual(refs.leftOut(unknown(10), 0), { report: null, keyframe: true });
    assert.deepEqual(refs.leftOut(p(11), 16), { report: null, keyframe: true }, 'and keeps to it: the key frame is on its way');

    const later = pageWith(0, 9);
    assert.deepEqual(later.leftOut(p(10), 0), { report: { start: 10, end: 10 }, keyframe: false });
    assert.deepEqual(later.leftOut(unknown(11), 16), { report: null, keyframe: true }, 'also in the middle of a wait');
  });

  it('asks for a key frame when no frame the page can decode has come in time', () => {
    const refs = pageWith(0, 9);
    assert.equal(PAGE_RECOVERY_TIMEOUT_MS, 500);
    assert.deepEqual(refs.leftOut(p(10), 1000), { report: { start: 10, end: 10 }, keyframe: false });
    // A console that goes on as if nothing had been said, at 10 frames a second (so that the 16 frames are not what ends it).
    assert.deepEqual(refs.leftOut(p(11), 1100), { report: { start: 10, end: 11 }, keyframe: false });
    assert.deepEqual(refs.leftOut(p(12), 1499), { report: { start: 10, end: 12 }, keyframe: false }, 'not before the time is up');
    assert.deepEqual(refs.leftOut(p(13), 1500), { report: null, keyframe: true }, 'half a second after the first frame left out');
    assert.deepEqual(refs.leftOut(p(14), 1600), { report: null, keyframe: true }, 'no report after that');
    assert.equal(refs.usable(p(15, 9)), true, 'a frame the page can decode is still taken if it comes before the key frame');
    refs.sent(p(15, 9));
    assert.deepEqual(refs.leftOut(p(16), 5000), { report: { start: 16, end: 16 }, keyframe: false }, 'the next wait has its own time');
  });

  it('the time can be set', () => {
    const refs = pageWith(0, 9, { timeoutMs: 100 });
    assert.equal(refs.leftOut(p(10), 0).keyframe, false);
    assert.equal(refs.leftOut(p(11), 100).keyframe, true);
  });

  it('asks for a key frame when the newest frame the page has is further back than a frame can build on', () => {
    const refs = pageWith(0, 99, { timeoutMs: 1e9 });
    for (let i = 100; i < 115; i++) assert.equal(refs.leftOut(p(i), i).keyframe, false, `frame ${i}: frame ${i + 1} can still build on 99`);
    assert.deepEqual(refs.leftOut(p(115), 115), { report: null, keyframe: true }, '116 would have to reach back 17 frames');

    const wrap = pageWith(65500, 65530, { timeoutMs: 1e9 });
    for (let i = 65531; i < 65531 + 15; i++) assert.equal(wrap.leftOut(p(i & 0xffff), i).keyframe, false);
    assert.equal(wrap.leftOut(p((65531 + 15) & 0xffff), 0).keyframe, true, 'the same across the wrap');
  });

  it('a page that has nothing gets no report: only a key frame helps', () => {
    const fresh = new PageRefs();
    assert.deepEqual(fresh.leftOut(p(5), 0), { report: null, keyframe: true });

    const refs = pageWith(0, 9);
    refs.forget();
    assert.equal(refs.usable(p(10)), false, 'the page took its session back: its decoder starts afresh');
    assert.deepEqual(refs.leftOut(p(10), 0), { report: null, keyframe: true });
    assert.equal(refs.usable(key(11)), true);

    const waiting = pageWith(0, 9);
    waiting.leftOut(p(10), 0);
    waiting.forget();
    assert.deepEqual(waiting.leftOut(p(11, 9), 16), { report: null, keyframe: true }, 'forgetting in the middle of a wait ends the reports');
    assert.equal(waiting.usable(p(12, 9)), false);
  });
});

describe('page gaps: what is measured', () => {
  it('counts the frames and the time from the first frame left out to the next frame sent', () => {
    const m = new GapMeter();
    assert.equal(m.sent(10, false), null, 'no gap, nothing to say');
    m.leftOut(1000, 'backlog');
    assert.equal(m.open, true);
    m.reported();
    m.leftOut(1016, 'reference');
    m.reported();
    m.leftOut(1033, 'reference');
    m.reported();
    assert.deepEqual(m.sent(1050.4, false), { cause: 'backlog', frames: 3, ms: 50, reports: 3, resumedOn: 'reference', fellBack: false });
    assert.equal(m.open, false);
    assert.equal(m.sent(1066, false), null);
  });

  it('says when a key frame was asked for after all, and that the picture came back on one', () => {
    const m = new GapMeter();
    m.reported();
    m.fellBack(); // outside a gap neither is counted
    m.leftOut(0, 'test');
    m.reported();
    m.fellBack();
    m.leftOut(600, 'test');
    assert.deepEqual(m.sent(900, true), { cause: 'test', frames: 2, ms: 900, reports: 1, resumedOn: 'keyframe', fellBack: true });
  });

  it('forgets a gap nobody saw the end of', () => {
    const m = new GapMeter();
    m.leftOut(0, 'backlog');
    m.cancel();
    assert.equal(m.open, false);
    assert.equal(m.sent(5000, true), null);
  });
});

describe('page recovery in words', () => {
  it('says that nothing was left out', () => {
    assert.deepEqual(describePageRecovery(null, 'corrupt-report'), ['page recovery (corrupt-report): no frame was left out on the way to the page']);
    assert.deepEqual(describePageRecovery(emptyPageRecovery()), ['page recovery (keyframe): no frame was left out on the way to the page']);
  });

  it('gives the numbers of both ways the picture came back', () => {
    const r = emptyPageRecovery();
    r.mode = 'corrupt-report';
    r.totals = { gaps: 3, frames: 26, reports: 15, onReference: 2, onKeyframe: 1, fellBack: 1, maxMs: 910, pageAsked: 1, pageAskedAfterReference: 1 };
    r.gaps = [
      { t: 5, cause: 'test', frames: 3, ms: 52, reports: 3, resumedOn: 'reference', fellBack: false },
      { t: 10, cause: 'test', frames: 4, ms: 70, reports: 4, resumedOn: 'reference', fellBack: false },
      { t: 15, cause: 'backlog', frames: 19, ms: 910, reports: 8, resumedOn: 'keyframe', fellBack: true },
    ];
    const text = describePageRecovery(r, 'corrupt-report').join('\n');
    assert.match(text, /^page recovery \(corrupt-report\): frames were left out 3 times \(test 2, backlog 1\), 26 frames in all; 15 reports of missing frames went to the console$/m);
    assert.match(text, /back on a frame built on an older one: 2 times; frames left out each time: median 3, most 4; ms from the first frame left out to the next frame sent: median 52, longest 70$/m);
    assert.match(text, /each time \(frames\/ms\): 3\/52 4\/70$/m);
    assert.match(text, /back on a key frame: once; frames left out each time: median 19, most 19; ms from the first frame left out to the next frame sent: median 910, longest 910; 1 of them after the cheaper way was given up$/m);
    assert.match(text, /the page asked for a key frame itself once, 1 of them within a second of the picture coming back without one/);
  });

  it('does not pass key frames off as the experiment when the link could not report', () => {
    const r = emptyPageRecovery();
    r.totals.gaps = 1;
    r.totals.onKeyframe = 1;
    r.gaps = [{ t: 1, cause: 'test', frames: 28, ms: 905, reports: 0, resumedOn: 'keyframe', fellBack: false }];
    const lines = describePageRecovery(r, 'corrupt-report');
    assert.match(lines[0]!, /^page recovery \(keyframe\) \(corrupt-report was asked for, but this link cannot report missing frames\)/);
    assert.ok(lines.includes('  back on a frame built on an older one: never'));
    assert.ok(!lines.join('\n').includes('given up'), 'a key frame is the only way there: nothing was given up');
  });
});
