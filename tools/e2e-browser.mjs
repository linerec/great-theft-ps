// SPDX-License-Identifier: AGPL-3.0-only
//
// End-to-end check in a REAL browser: starts the bridge with a test double for the console (test/support/fake-link.ts), opens headless Chrome on the
// console page, lets the page drive keyboard/mouse input, and waits for the page's report. Also checks what the
// simulated console itself received (the server-side truth). Needs Chrome or Edge; run with `npm run e2e`.
// `E2E_WORKER=1 npm run e2e` runs the same checks with the picture decoded and drawn by a worker (the page's ?worker=1).
// `E2E_GPU=1 npm run e2e` leaves the graphics card on (no --disable-gpu, no SwiftShader): the system's hardware codecs are
// then there, which the HEVC check needs on a Mac; some of the picture checks may read colours a little differently.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FakeLink } from '../test/support/fake-link.ts';
import { describePageRecovery } from '../src/bridge/page-refs.ts';
import { StreamResearch } from '../src/bridge/ps5-link.ts';
import { startBridge } from '../src/bridge/server.ts';
import { ConsoleStore } from '../src/console/store.ts';
import { StudyStore } from '../src/bridge/study-store.ts';
import { SettingsStore } from '../src/bridge/settings-store.ts';
import { e2ePageUrl, workerAsked, workerDrew } from './e2e-url.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const chrome = candidates.find((p) => existsSync(p));
if (!chrome) {
  console.error('No Chrome/Edge found. Set CHROME to its path.');
  process.exit(2);
}

let mock;
let maxRightX = 0; // the mouse is only moved for a while, so look at the largest value seen, not the last
let resolveReport;
const reported = new Promise((r) => (resolveReport = r));
// The registration form is driven too, against a stubbed console (the real flow has its own tests).
const storeDir = mkdtempSync(path.join(tmpdir(), 'gtp-e2e-store-'));
const store = new ConsoleStore(path.join(storeDir, 'consoles.json'));
const study = new StudyStore(path.join(storeDir, 'study'));
const settings = new SettingsStore(path.join(storeDir, 'settings'));
let registerCall;
let psnCode;
// E2E_DROP_EVERY=2 makes the bridge leave one frame out on purpose every two seconds, and the test double then pretends
// to encode as a console does (each frame builds on the one before; see FakeLinkOptions.deltas). With
// E2E_PAGE_RECOVERY=corrupt-report the picture has to come back without a key frame every time (src/bridge/page-refs.ts);
// without it, on a key frame. The pictures are PNG and whole either way: this checks the bridge's part, not a decoder.
const pageRecovery = process.env.E2E_PAGE_RECOVERY === 'corrupt-report' ? 'corrupt-report' : 'keyframe';
const dropEverySeconds = Number(process.env.E2E_DROP_EVERY ?? 0);
const recoveryTrial = dropEverySeconds > 0 || process.env.E2E_PAGE_RECOVERY !== undefined;
const research = recoveryTrial ? new StreamResearch() : undefined;
const bridge = await startBridge({
  host: '127.0.0.1',
  port: 0,
  root,
  store,
  study,
  settings,
  api: {
    psn: async (code) => {
      psnCode = code;
      return 'AgEAAAAAAAA=';
    },
    // The form sends only an address, so the bridge asks the network what is there first; answer like a PS5 would.
    discover: async () => ({
      hosts: [{ address: '192.168.1.50', state: 'ready', statusCode: 200, hostId: '0123456789AB', hostName: 'E2E', hostType: 'PS5', isPs5: true, target: 'ps5-1', runningAppTitleId: 'PPSA00001_00', runningAppName: 'E2E Game' }],
    }),
    register: async (o) => {
      registerCall = o;
      return {
        target: 'ps5-1', mac: '0123456789ab', nickname: 'E2E console', rpKeyType: 2,
        registKey: Buffer.from('61626364656667680000000000000000', 'hex'), rpKey: Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
      };
    },
  },
  ...(research ? { research } : {}),
  ...(pageRecovery === 'corrupt-report' ? { pageRecovery } : {}),
  ...(dropEverySeconds > 0 ? { testDropFrameEveryMs: dropEverySeconds * 1000 } : {}),
  createLink: () => {
    mock = new FakeLink(recoveryTrial ? { deltas: true } : {});
    const original = mock.sendPad.bind(mock);
    mock.sendPad = (seq, state) => {
      maxRightX = Math.max(maxRightX, Math.abs(state.rightX));
      original(seq, state);
    };
    return mock;
  },
  onE2eReport: (r) => resolveReport(r),
  // E2E_RTC_DROP=0.05 throws away that share of the data channel's datagrams: the page must not notice.
  ...(process.env.E2E_RTC_DROP ? { rtc: { dropOutgoing: Number(process.env.E2E_RTC_DROP) } } : {}),
});

const profileDir = mkdtempSync(path.join(tmpdir(), 'gtp-e2e-'));
const url = e2ePageUrl(bridge.url, 'e2e=1'); // the PS5 page is the default view
const gpuFlags = process.env.E2E_GPU === '1' ? [] : ['--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const child = spawn(chrome, ['--headless=new', ...gpuFlags, '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--window-size=1440,900', `--user-data-dir=${profileDir}`, url], { stdio: 'ignore', windowsHide: true });

let exitCode = 1;
try {
  const report = await Promise.race([reported, new Promise((_, rej) => setTimeout(() => rej(new Error('no report from the browser within 45 s')), 45000))]);
  console.log(report.lines.join('\n'));
  if (process.env.E2E_FRAME_OUT && typeof report.frame === 'string' && report.frame.startsWith('data:image/png;base64,')) {
    writeFileSync(process.env.E2E_FRAME_OUT, Buffer.from(report.frame.slice(22), 'base64'));
    console.log(`saved the last test-double frame to ${process.env.E2E_FRAME_OUT}`);
  }
  // Server-side truth: what the test double actually received.
  const serverOk = mock && mock.padCount > 20 && mock.lastPad.leftY < -0.99 && mock.lastPad.r2 === 255 && maxRightX > 0.05;
  console.log(
    `${serverOk ? 'ok  ' : 'FAIL'} the test double received the pad (pads ${mock?.padCount}, leftY ${mock?.lastPad.leftY.toFixed(2)}, r2 ${mock?.lastPad.r2}, largest right stick seen ${maxRightX.toFixed(2)})`,
  );
  // The account id came from the PSN step of the page (stubbed), not typed into the registration form.
  const registerOk =
    psnCode === 'E2ELoginCode-123' && registerCall?.host === '192.168.1.50' && String(registerCall?.pin) === '24680135' && registerCall?.accountId === 'AgEAAAAAAAA=' &&
    !!store.get('0123456789ab') && store.accountId === 'AgEAAAAAAAA=';
  console.log(`${registerOk ? 'ok  ' : 'FAIL'} the bridge got the login code from the page, fetched the account id, and used it for the registration (target ${registerCall?.target})`);
  let recoveryOk = true;
  if (research) {
    const recovery = research.snapshot().leg?.recovery;
    for (const l of describePageRecovery(recovery, pageRecovery)) console.log(l);
    if (dropEverySeconds > 0) {
      // Only the frames left out on purpose: a page that took its session back starts from a key frame either way.
      const onPurpose = (recovery?.gaps ?? []).filter((g) => g.cause === 'test');
      recoveryOk = onPurpose.length > 0 && onPurpose.every((g) => (pageRecovery === 'corrupt-report' ? g.resumedOn === 'reference' && !g.fellBack && g.reports >= 1 : g.resumedOn === 'keyframe' && g.reports === 0));
      console.log(`${recoveryOk ? 'ok  ' : 'FAIL'} after each of the ${onPurpose.length} frames left out on purpose the picture came back ${pageRecovery === 'corrupt-report' ? 'on a frame built on an older one, with the console told what was missing' : 'on a key frame'}`);
    }
  }
  // Counted with the page's own verdict, which the result at the end is made of.
  if (!recoveryOk) report.pass = false;
  // The scores the page made in the study of the mouse feel are on the server, as the person who played (nobody logs in here: "local").
  const kept = study.list('local');
  // The page scored #01 (7), then #02 with a mark (4), took that back, and scored #02 again (9): the server has the two that count.
  const studyOk = kept.length === 2 && kept[0].rating.preset === 'r1-01' && kept[0].rating.score === 7 && kept[1].rating.preset === 'r1-02' && kept[1].rating.score === 9 && kept[1].rating.flags.stop === undefined;
  console.log(`${studyOk ? 'ok  ' : 'FAIL'} the server kept the scores of the study (${kept.map((k) => `${k.rating.preset}:${k.rating.score}`).join(', ')})`);
  // Asked for the worker: a page that drew the picture itself all the same (the flag lost on the way) must not pass as the worker's run.
  const workerOk = !workerAsked() || workerDrew(report.lines);
  if (workerAsked()) console.log(`${workerOk ? 'ok  ' : 'FAIL'} this run was the worker's: the page says its picture was drawn by one`);
  exitCode = report.pass && serverOk && registerOk && studyOk && workerOk ? 0 : 1;
  console.log(exitCode === 0 ? '\nE2E PASS' : '\nE2E FAIL');
} catch (e) {
  console.error(String(e.message ?? e));
} finally {
  child.kill();
  await bridge.close();
  setTimeout(() => {
    try {
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(storeDir, { recursive: true, force: true });
    } catch {
      /* the browser may still hold files for a moment */
    }
    process.exit(exitCode);
  }, 800);
}
