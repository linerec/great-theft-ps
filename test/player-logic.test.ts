// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { setLang, t } from '../src/i18n/index.ts';
import {
  captureName, closedWithError, CONNECTED_KEY, DEFAULT_LOOK, describeClosed, fallbackTextBox, needsLogin, presenceShown, stepsView, viewportContent, formatClock, frameStampUs, HudVisibility, initialOf, lookFilter, lowerQuality, pickClipFormat, pictureFallback, QUALITY_TEXT, rateConnection, readLook, Series, sessionActive, signalReadout, StepDownAdvisor, setupDone, setupSteps, timeLeft, touchStatus, warningsCrossed, warningText, describeHolder, timeOfDay,
  consoleKind,
} from '../web/player-logic.ts';

/** Runs `body` with the page in Korean, and puts English back whatever happens. */
function inKorean(body: () => void): void {
  setLang('ko');
  try {
    body();
  } finally {
    setLang('en');
  }
}

describe('the controls over the picture (HudVisibility)', () => {
  it('keeps the controls and quota clock live while resuming, then ends them when retries fail', () => {
    const h = new HudVisibility(1000);
    h.setLive(sessionActive('ready'), 0);
    h.setLive(sessionActive('resuming'), 500);
    assert.equal(h.visible(999), true);
    assert.equal(h.visible(1000), false, 'a resume does not restart the player activity clock');
    assert.equal(timeLeft({ remaining: 60, heardAt: 0, now: 5000, streaming: sessionActive('resuming') }), 55);
    h.poke(5000);
    h.setLive(sessionActive('closed'), 5000);
    assert.equal(h.visible(5000), false);
    assert.equal(sessionActive('connecting'), false);
    assert.equal(sessionActive('idle'), false);
  });
  it('are not there before there is a picture', () => {
    const h = new HudVisibility(1000);
    h.poke(0);
    assert.equal(h.visible(10), false);
  });

  it('show when the picture starts, and hide after the quiet time', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 100);
    assert.equal(h.visible(100), true);
    assert.equal(h.visible(1099), true);
    assert.equal(h.visible(1100), false);
  });

  it('come back with every movement and stay while it goes on', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 0);
    h.poke(900);
    assert.equal(h.visible(1500), true);
    assert.equal(h.visible(1900), false);
  });

  it('stay while the pointer is on them or a panel is open', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 0);
    h.hovering = true;
    assert.equal(h.visible(60_000), true);
    h.hovering = false;
    h.panelOpen = true;
    assert.equal(h.visible(60_000), true);
    h.panelOpen = false;
    assert.equal(h.visible(60_000), false);
  });

  it('are hidden while the mouse is captured by the game, whatever else is true', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 0);
    h.setLocked(true, 10);
    h.hovering = true;
    h.panelOpen = true;
    h.poke(20);
    assert.equal(h.visible(30), false);
  });

  it('come back at once when the mouse is let go, even after a long time locked', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 0);
    h.setLocked(true, 10);
    assert.equal(h.visible(600_000), false);
    h.setLocked(false, 600_000);
    assert.equal(h.visible(600_001), true);
    assert.equal(h.visible(601_001), false);
  });

  it('go away when the connection ends', () => {
    const h = new HudVisibility(1000);
    h.setLive(true, 0);
    h.hovering = true;
    h.setLive(false, 5);
    assert.equal(h.visible(6), false);
  });
});

describe('rateConnection', () => {
  const ok = { fps: 60, wantFps: 60, rttMs: 12, hitchesLast10s: 0 };
  it('is great when it is smooth and close', () => assert.equal(rateConnection(ok), 'great'));
  it('is none with no frames', () => assert.equal(rateConnection({ ...ok, fps: 0 }), 'none'));
  it('gets worse with delay', () => {
    assert.equal(rateConnection({ ...ok, rttMs: 50 }), 'good');
    assert.equal(rateConnection({ ...ok, rttMs: 100 }), 'fair');
    assert.equal(rateConnection({ ...ok, rttMs: 200 }), 'poor');
  });
  it('gets worse with stutter', () => {
    assert.equal(rateConnection({ ...ok, hitchesLast10s: 1 }), 'good');
    assert.equal(rateConnection({ ...ok, hitchesLast10s: 3 }), 'fair');
    assert.equal(rateConnection({ ...ok, hitchesLast10s: 6 }), 'poor');
  });
  it('gets worse with frames that do not arrive', () => {
    assert.equal(rateConnection({ ...ok, fps: 45 }), 'fair'); // 75 %
    assert.equal(rateConnection({ ...ok, fps: 25 }), 'poor'); // 42 %
    assert.equal(rateConnection({ ...ok, fps: 54 }), 'great'); // 90 %: a frame or two short is not worth a word
  });
  it('does not judge the frame rate when the wanted one is not known', () => {
    assert.equal(rateConnection({ ...ok, wantFps: 0, fps: 20 }), 'great');
  });
  it('has a word for each rating, in the language of the page when it is shown', () => {
    assert.deepEqual(Object.values(QUALITY_TEXT).map((w) => t(w)), ['Excellent', 'Good', 'Fair', 'Poor', 'No signal']);
    inKorean(() => assert.deepEqual(Object.values(QUALITY_TEXT).map((w) => t(w)), ['매우 좋음', '좋음', '보통', '나쁨', '신호 없음']));
  });
});

describe('the signal indicator and the touch menu (signalReadout, touchStatus)', () => {
  it('says the picture is coming, in neutral words, until the first frame of a stream', () => {
    assert.deepEqual(signalReadout({ fps: 0, rttMs: 12, quality: 'none', sawFrame: false }), { q: 'waiting', text: 'Receiving picture…' });
    inKorean(() => assert.equal(signalReadout({ fps: 0, rttMs: 0, quality: 'none', sawFrame: false }).text, '화면을 받는 중…'));
  });
  it('says "No signal" only when frames stop after they had come, and the numbers otherwise', () => {
    assert.deepEqual(signalReadout({ fps: 0, rttMs: 12, quality: 'none', sawFrame: true }), { q: 'none', text: 'No signal' });
    assert.deepEqual(signalReadout({ fps: 60, rttMs: 12.4, quality: 'great', sawFrame: true }), { q: 'great', text: '60 fps · 12 ms' });
    assert.deepEqual(signalReadout({ fps: 30, rttMs: 0, quality: 'fair', sawFrame: true }), { q: 'fair', text: '30 fps' });
  });
  it('leads the touch menu with a plain word, the numbers after it', () => {
    const s = { quality: 'fair' as const, sawFrame: true, fps: 58, kbps: 12000, delayMs: 33.4, hitches: 2 };
    assert.deepEqual(touchStatus(s), { word: 'Signal: Fair', detail: '58 fps · 12000 kbps · display delay 33 ms · hitches 2' });
    assert.deepEqual(touchStatus({ ...s, sawFrame: false }), { word: 'Receiving picture…', detail: '' });
    inKorean(() => assert.equal(touchStatus({ ...s, quality: 'good' }).word, '신호: 좋음'));
  });
});

describe('Series', () => {
  it('keeps the last values, oldest first', () => {
    const s = new Series(3);
    for (const v of [1, 2, 3, 4, 5]) s.push(v);
    assert.deepEqual([...s.values], [3, 4, 5]);
    assert.equal(s.last, 5);
    assert.equal(s.max, 5);
    assert.equal(s.sumLast(2), 9);
    s.clear();
    assert.equal(s.last, 0);
    assert.equal(s.max, 0);
  });
});

describe('formatClock', () => {
  it('writes minutes and seconds, and hours when there are some', () => {
    assert.equal(formatClock(5), '0:05');
    assert.equal(formatClock(754), '12:34');
    assert.equal(formatClock(3723), '1:02:03');
    assert.equal(formatClock(-4), '0:00');
    assert.equal(formatClock(59.9), '0:59');
  });
});

describe('captureName', () => {
  it('is the person\'s own date and time, with the extension', () => {
    assert.equal(captureName(new Date(2026, 10, 24, 9, 5, 7), 'png'), 'gtp-20261124-090507.png');
    assert.equal(captureName(new Date(2026, 0, 2, 23, 59, 0), 'webm'), 'gtp-20260102-235900.webm');
  });
});

describe('pickClipFormat', () => {
  it('takes the first format the browser can record, best first', () => {
    assert.deepEqual(pickClipFormat(() => true), { type: 'video/webm;codecs=vp9,opus', ext: 'webm' });
    assert.deepEqual(pickClipFormat((t) => t === 'video/webm'), { type: 'video/webm', ext: 'webm' });
  });
  it('falls back to mp4 where only that exists (Safari)', () => {
    assert.deepEqual(pickClipFormat((t) => t.startsWith('video/mp4')), { type: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' });
  });
  it('says so when nothing can be recorded', () => assert.equal(pickClipFormat(() => false), null));
});

describe('the picture look', () => {
  it('retains a stalled picture while resuming, with a short status, and clears it once the session ends', () => {
    assert.deepEqual(pictureFallback('resuming', 5000), { keepPicture: true, text: 'Reconnecting…' });
    assert.equal(pictureFallback('ready', 100), null);
    assert.deepEqual(pictureFallback('ready', 5000), { keepPicture: false, text: 'Waiting for video…' });
    assert.deepEqual(pictureFallback('closed', 5000), { keepPicture: false, text: '' });
  });

  it('changes nothing by default, and says "none" so the browser does no work', () => {
    assert.equal(lookFilter(DEFAULT_LOOK), 'none');
  });
  it('writes a filter for what was changed', () => {
    assert.equal(lookFilter({ ...DEFAULT_LOOK, brightness: 110, saturation: 120 }), 'brightness(110%) contrast(100%) saturate(120%)');
  });
  it('makes a saved look safe: bad values go back, good ones stay, extremes are held in range', () => {
    assert.deepEqual(readLook(null), DEFAULT_LOOK);
    assert.deepEqual(readLook({ fit: 'nonsense', brightness: 'x', contrast: null, saturation: undefined }), DEFAULT_LOOK);
    assert.deepEqual(readLook({ fit: 'cover', brightness: 120, contrast: 90, saturation: 0 }), { brightness: 120, contrast: 90, saturation: 0 }, 'a "fit" saved by an older page is dropped: the picture is always shown whole');
    assert.deepEqual(readLook({ brightness: 9999, contrast: -5, saturation: 500 }), { brightness: 150, contrast: 50, saturation: 200 });
  });
});

describe('the time left', () => {
  it('warns once, at the point passed while counting down', () => {
    assert.deepEqual(warningsCrossed(400, 290), [300]);
    assert.deepEqual(warningsCrossed(290, 280), []);
    assert.deepEqual(warningsCrossed(70, 55), [60]);
    assert.deepEqual(warningsCrossed(310, 50), [300, 60]);
    assert.deepEqual(warningsCrossed(605, 598), [600], 'ten minutes before, too');
  });
  it('does not warn when the time goes up (a new day), and the points work again afterwards', () => {
    assert.deepEqual(warningsCrossed(10, 7200), []);
    assert.deepEqual(warningsCrossed(7200, 299), [600, 300]);
  });
  it('does not warn for a reading exactly at the point it started on', () => {
    assert.deepEqual(warningsCrossed(300, 299), []);
  });
  it('says it in words', () => {
    assert.equal(warningText(300), '5 min left today. Save your game now.');
    assert.equal(warningText(60), '1 min left. Save your game now: it ends in a minute.');
    assert.equal(warningText(600, true), '10 min until bedtime. Save your game now.');
    assert.equal(warningText(60, true), '1 min until bedtime. Save your game now: it ends in a minute.');
  });
  it('says it in the language of the page', () => {
    inKorean(() => {
      assert.equal(warningText(300), '오늘 남은 시간이 5분입니다. 지금 게임을 저장하세요.');
      assert.equal(warningText(60), '1분 남았습니다. 지금 게임을 저장하세요. 1분 뒤에 끝납니다.');
      assert.equal(warningText(300, true), '잘 시간까지 5분 남았습니다. 지금 게임을 저장하세요.');
    });
  });
});

describe('initialOf', () => {
  it('is the first letter, upper case, or a question mark', () => {
    assert.equal(initialOf('owner'), 'O');
    assert.equal(initialOf('  aiden'), 'A');
    assert.equal(initialOf('민지'), '민');
    assert.equal(initialOf(''), '?');
  });
});

describe('describeClosed', () => {
  it('turns the connection\'s English reasons into words, and passes anything else on as it is', () => {
    assert.equal(describeClosed('disconnected'), 'Disconnected.');
    assert.equal(describeClosed(''), 'Disconnected.');
    assert.match(describeClosed('connection failed'), /^Could not reach the server\./);
    assert.match(describeClosed('another client is connected'), /^Another device is using this PS5/);
    assert.equal(describeClosed('Your time for today is up'), 'Your time for today is up');
  });
  it('says the reasons in Korean when the page is Korean, and still passes anything else on', () => {
    inKorean(() => {
      assert.match(describeClosed('disconnected'), /끊었습니다/);
      assert.match(describeClosed('connection failed'), /서버에 연결하지 못했습니다/);
      assert.match(describeClosed('another client is connected'), /다른 기기/);
      assert.equal(describeClosed('오늘 사용할 수 있는 시간이 끝났습니다'), '오늘 사용할 수 있는 시간이 끝났습니다');
    });
  });
  it('says who is playing, since when and how long they have left, when the bridge said who holds the console', () => {
    const since = new Date(2026, 11, 7, 19, 10).getTime();
    assert.equal(timeOfDay(since), '19:10');
    assert.equal(timeOfDay(new Date(2026, 0, 1, 7, 5).getTime()), '07:05');
    assert.equal(describeClosed('another client is connected', { name: 'Jiho', since, remainingSeconds: 23 * 60 - 20 }), 'Jiho is playing (since 19:10, 23 min left).');
    assert.equal(describeHolder({ name: 'Dad', since, remainingSeconds: null }), 'Dad is playing (since 19:10).');
    assert.equal(describeHolder({ name: null, since, remainingSeconds: null }), 'Another device is using this PS5 (since 19:10).');
    inKorean(() => assert.equal(describeHolder({ name: 'Jiho', since, remainingSeconds: 60 }), 'Jiho 님이 플레이 중입니다 (19:10부터, 1분 남음).'));
  });
});

describe('timeLeft', () => {
  const base = { remaining: 600, heardAt: 1_000, now: 61_000 };
  it('does not count down while no stream is running (the bridge has used nothing)', () => {
    assert.equal(timeLeft({ ...base, streaming: false }), 600);
  });
  it('counts down from what the bridge said while a stream runs', () => {
    assert.equal(timeLeft({ ...base, streaming: true }), 540);
  });
  it('never goes below zero, and has no number where there is no limit', () => {
    assert.equal(timeLeft({ ...base, now: 9_999_999, streaming: true }), 0);
    assert.equal(timeLeft({ remaining: null, heardAt: 0, now: 5, streaming: true }), null);
  });
});

describe('the setup steps', () => {
  const states = (o: Parameters<typeof setupSteps>[0]): string => setupSteps(o).map(([, s]) => s).join(' ');

  it('says what is left to do, step by step', () => {
    assert.equal(states({ apiOk: false, hasConsole: false, linkState: 'idle' }), 'now todo todo todo todo');
    assert.equal(states({ apiOk: true, hasConsole: false, linkState: 'idle' }), 'done todo now todo todo');
    assert.equal(states({ apiOk: true, hasConsole: true, presence: 'absent', linkState: 'idle' }), 'done now done todo todo');
    assert.equal(states({ apiOk: true, hasConsole: true, presence: 'standby', linkState: 'idle' }), 'done done done now todo');
  });

  it('is done, and only then folds into one line, when the stream runs on a console that answers', () => {
    const streaming = setupSteps({ apiOk: true, hasConsole: true, presence: 'ready', linkState: 'ready' });
    assert.equal(setupDone(streaming), true);
    assert.equal(setupDone(setupSteps({ apiOk: true, hasConsole: true, presence: 'ready', linkState: 'resuming' })), true, 'a brief interruption does not unfold setup again');
    assert.equal(setupDone(setupSteps({ apiOk: true, hasConsole: true, presence: 'ready', linkState: 'connecting' })), false);
    assert.equal(setupDone(setupSteps({ apiOk: false, hasConsole: true, presence: 'ready', linkState: 'ready' })), false, 'the bridge going away brings the dots back');
  });

  it('are left out once a stream has worked in this browser, and come back when something is wrong', () => {
    const steps = (o: Partial<Parameters<typeof setupSteps>[0]>) => setupSteps({ apiOk: true, hasConsole: true, presence: 'standby', linkState: 'idle', ...o });
    // The first time: the steps, then the one line while it streams.
    assert.equal(stepsView({ steps: steps({}), connectedBefore: false, failed: false }), 'steps');
    assert.equal(stepsView({ steps: steps({ presence: 'ready', linkState: 'ready' }), connectedBefore: false, failed: false }), 'done');
    // Afterwards: nothing, before connecting ("Connect" being next is no trouble), while streaming, and after a plain disconnect.
    assert.equal(stepsView({ steps: steps({}), connectedBefore: true, failed: false }), 'hidden');
    assert.equal(stepsView({ steps: steps({ presence: 'ready', linkState: 'ready' }), connectedBefore: true, failed: false }), 'hidden');
    assert.equal(stepsView({ steps: steps({ linkState: 'closed' }), connectedBefore: true, failed: closedWithError('closed', 'disconnected') }), 'hidden');
    // Something wrong: the steps again.
    assert.equal(stepsView({ steps: steps({ linkState: 'closed' }), connectedBefore: true, failed: closedWithError('closed', 'connection failed') }), 'steps');
    assert.equal(stepsView({ steps: steps({ presence: 'absent' }), connectedBefore: true, failed: false }), 'steps');
    assert.equal(stepsView({ steps: steps({ apiOk: false }), connectedBefore: true, failed: false }), 'steps');
    assert.equal(stepsView({ steps: steps({ hasConsole: false }), connectedBefore: true, failed: false }), 'steps');
    assert.equal(CONNECTED_KEY, 'gtp.connectedOnce');
  });

  it('knows a stream that ended with something wrong from one that was ended', () => {
    assert.equal(closedWithError('closed', ''), false);
    assert.equal(closedWithError('closed', 'disconnected'), false);
    assert.equal(closedWithError('closed', 'another client is connected'), true);
    assert.equal(closedWithError('ready', 'connection failed'), false, 'only a closed stream');
  });
});

describe('what the console card says (presenceShown)', () => {
  it('says "playing" while the stream runs, whatever the look before it said', () => {
    assert.equal(presenceShown('standby', true), 'playing');
    assert.equal(presenceShown(undefined, true), 'playing');
  });
  it('says what the console answered otherwise', () => {
    assert.equal(presenceShown('standby', false), 'standby');
    assert.equal(presenceShown('ready', false), 'ready');
    assert.equal(presenceShown('absent', false), 'absent');
    assert.equal(presenceShown(undefined, false), 'checking');
    assert.equal(presenceShown('checking', false), 'checking');
  });
});

describe('a bridge that asks for a login (needsLogin)', () => {
  it('is an answer 401 that says login, and nothing else', () => {
    assert.equal(needsLogin({ status: 401, data: { error: 'unauthorized', login: true } }), true);
    assert.equal(needsLogin({ status: 401, data: { error: 'unauthorized' } }), false, 'a token bridge: the token is what is missing');
    assert.equal(needsLogin({ status: 200, data: { consoles: [] } }), false);
    assert.equal(needsLogin(null), false, 'no answer at all is not a login');
  });
});

describe('the decoder time stamp of a frame (frameStampUs)', () => {
  it('is the frame\'s own time when the frames are apart', () => {
    assert.equal(frameStampUs(-1, 0), 0);
    assert.equal(frameStampUs(0, 16.7), 16700);
  });

  it('is never the same for two frames of a burst that arrived in the same ms, nor one that goes back', () => {
    const seen = new Set<number>();
    let last = -1;
    for (const ptsMs of [100, 100, 100, 99, 101]) {
      last = frameStampUs(last, ptsMs);
      assert.equal(seen.has(last), false, `${ptsMs} got a number already used`);
      seen.add(last);
    }
    assert.deepEqual([...seen], [100000, 100001, 100002, 100003, 101000]);
  });
});


describe('offering a lighter picture', () => {
  /** Feeds `seconds` seconds from `from` on; the times (s) at which it asked. */
  const feed = (a: StepDownAdvisor, from: number, seconds: number, fps: (second: number) => number, hitches = 0): number[] => {
    const asked: number[] = [];
    for (let i = 0; i < seconds; i++) if (a.push({ now: (from + i) * 1000, fps: fps(i), wantFps: 60, hitches })) asked.push(from + i);
    return asked;
  };

  it('goes one step down the presets, and nowhere from the lightest or from a name that is none', () => {
    assert.equal(lowerQuality('quality'), 'low-latency');
    assert.equal(lowerQuality('low-latency'), 'balanced');
    assert.equal(lowerQuality('balanced'), 'saver');
    assert.equal(lowerQuality('saver'), null);
    assert.equal(lowerQuality('custom'), null);
  });

  it('says nothing while the picture keeps up, a short dip included', () => {
    const a = new StepDownAdvisor();
    a.restart(0);
    assert.deepEqual(feed(a, 0, 300, (i) => (i % 30 < 5 ? 20 : 60)), []);
  });

  it('asks once when half of twenty seconds were bad, and then keeps quiet for three minutes', () => {
    const a = new StepDownAdvisor();
    a.restart(0);
    const asked = feed(a, 0, 370, () => 30);
    assert.equal(asked.length, 2);
    assert.equal(asked[0], 24, 'the first fifteen seconds of a stream do not count, however bad they are: ten bad ones after them');
    assert.equal(asked[1], 24 + 180 + 9);
    const rough = new StepDownAdvisor();
    rough.restart(0);
    assert.deepEqual(feed(rough, 0, 60, (i) => (i < 15 ? 10 : 60)), [], 'a rough start followed by a clean picture asks nothing');
  });

  it('counts a screen that stutters as bad even at the full frame rate', () => {
    const a = new StepDownAdvisor();
    a.restart(0);
    assert.equal(feed(a, 0, 40, () => 60, 2).length, 1);
    const b = new StepDownAdvisor();
    b.restart(0);
    assert.equal(feed(b, 0, 40, () => 60, 1).length, 0, 'one stutter a second is not the line giving up');
  });

  it('leaves out seconds with no picture at all, and starts over when the stream or its quality changes', () => {
    const a = new StepDownAdvisor();
    a.restart(0);
    assert.deepEqual(feed(a, 0, 120, () => 0), [], 'a hidden tab says nothing about the line');
    assert.deepEqual(feed(a, 120, 9, () => 30), []);
    a.restart(129_000);
    assert.deepEqual(feed(a, 129, 9, () => 30), [], 'the nine bad seconds before the change do not count');
    assert.deepEqual(feed(a, 138, 16, () => 30), [153], 'and the new stream gets its first seconds too');
  });
});

describe('the words over the picture', () => {
  it('grow with the canvas, which has the picture\'s own size and is scaled down to the screen', () => {
    assert.equal(fallbackTextBox(1920, 1080).size, 36, 'on a 1080p picture 16 px were a few pixels on the screen');
    assert.equal(fallbackTextBox(960, 540).size, 18);
    assert.equal(fallbackTextBox(320, 180).size, 16, 'never smaller than 16');
    const box = fallbackTextBox(1920, 1080);
    assert.ok(box.boxW > 'Reconnecting…'.length * box.size * 0.5 && box.boxW <= 1920);
    assert.ok(box.boxH > box.size * 2);
  });
});

describe('the viewport', () => {
  it('cannot be zoomed while playing, and is the page\'s own otherwise', async () => {
    const { readFileSync } = await import('node:fs');
    const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.ok(html.includes(`<meta name="viewport" content="${viewportContent(false)}">`), 'outside a game it is what the page starts with');
    assert.match(viewportContent(true), /maximum-scale=1/);
    assert.match(viewportContent(true), /user-scalable=no/);
    assert.match(viewportContent(true), /viewport-fit=cover/, 'the picture still reaches under a notch');
  });
});

describe('padBusy: is someone playing', () => {
  it('is true for a button, a pulled trigger or a stick off centre, and false for a resting pad', async () => {
    const { padBusy } = await import('../web/player-logic.ts');
    const rest = { buttons: 0, l2: 0, r2: 0, leftX: 0.05, leftY: -0.08, rightX: 0.1, rightY: 0 };
    assert.equal(padBusy(rest), false, 'a resting stick drifts a little');
    assert.equal(padBusy({ ...rest, buttons: 1 }), true);
    assert.equal(padBusy({ ...rest, r2: 200 }), true);
    assert.equal(padBusy({ ...rest, r2: 5 }), false);
    assert.equal(padBusy({ ...rest, rightX: -0.5 }), true);
    assert.equal(padBusy({ ...rest, leftY: 0.3 }), true);
  });
});

describe('the name of a console', () => {
  it('is the one people know, not the one of its protocol', () => {
    assert.equal(consoleKind('ps5-1'), 'PS5');
    assert.equal(consoleKind('ps4-10'), 'PS4');
    assert.equal(consoleKind('PS4'), 'PS4');
    assert.equal(consoleKind(''), 'PS5');
  });
});
