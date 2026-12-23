// SPDX-License-Identifier: AGPL-3.0-only
//
// The bridge: serves the web client and relays between ONE browser client and a console link.
//
// Safety, because this process can press buttons on a console:
//  - binds to loopback unless told otherwise. On loopback no token is needed (the checks below keep other web pages and
//    other hosts out). Listening beyond loopback REQUIRES a token (first message, constant-time compare);
//  - the WebSocket upgrade must be same-origin, so a random web page cannot drive it;
//  - with `accounts`, every address needs a login (or the token): people have a role and minutes per day, and a stream
//    that runs out of minutes is ended;
//  - one client at a time; a second one is refused;
//  - when the client goes quiet or disconnects the pad is released, so no button can stay stuck on the console;
//  - messages are size limited and rate limited; video is dropped (not queued) when the client cannot keep up;
//  - the picture, sound and pads may move to a WebRTC data channel (rtc/), set up over this logged-in WebSocket: its
//    UDP socket answers only checks made with the password given in that answer, and only the certificate named in
//    the page's offer. The WebSocket stays for everything else, and carries the picture again if the channel goes.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

import { emptyPadState } from '../engine/types.ts';
import { langOf, translate } from '../i18n/index.ts';
import type { ConsoleLink, LinkAudioHeader } from './console-link.ts';
import { Backlog } from './backlog.ts';
import { GapMeter, PageRefs, type GapCause, type PageFrame, type PageGap } from './page-refs.ts';
import { decodePad, decodePing, encodeAudio, encodeParts, encodePong, encodeRumble, encodeSound, encodeVideo, isNeutral, MSG, RTC_VIDEO_LIFETIME_MS, type ClientControl } from './protocol.ts';
import { RtcPeer } from './rtc/peer.ts';
import { rtcPlace } from './rtc/addresses.ts';
import { DEFAULT_QUALITY, parseQuality, type QualityRequest } from './quality.ts';
import type { ConsoleStore } from '../console/store.ts';
import type { AccountStore, PublicUser } from './accounts.ts';
import type { DevReload } from './devreload.ts';
import { handleApi, type ApiOptions } from './api.ts';
import { clientAddress, isPlainViaProxy, userOf } from './auth-api.ts';
import type { Handover } from './handover.ts';
import type { StudyStore } from './study-store.ts';
import type { SettingsStore } from './settings-store.ts';
import { DelayLine, type LinkSimProfile } from './linksim.ts';
import type { StreamResearch } from './ps5-link.ts';
import { portInUse, probeHostFor } from './ports.ts';
import { classifyClient, coarseDevice, probeWithin, type PathProbe } from './runlog.ts';
import { handleStatic, hostAllowed, hostName, originAllowed, send } from './static.ts';
import { explainListenError } from './tls.ts';
import { acceptUpgrade, type WsConnection } from './ws.ts';

const MAX_MESSAGE_BYTES = 64 * 1024; // from the client: pads and small JSON only
const AUTH_TIMEOUT_MS = 5000;
const SILENCE_MS = 2000;
/**
 * One request for a key frame at a time: no second one until the console's key frame has come, or this long has passed
 * (a real console takes about 0.9 s to answer; asking again meanwhile only makes it start over).
 */
const KEYFRAME_REQUEST_TIMEOUT_MS = 1200;
/** A key frame does not come sooner than this after it was asked for (measured: about 0.9 s). */
const KEYFRAME_ARRIVES_MS = 800;
const MAX_PADS_PER_SECOND = 2000;

/** The console leg's loss and repair since the running stream began, for the page's stats overlay; nothing without one. */
export function consoleCounters(research: StreamResearch | undefined): { console?: { framesLost: number; fecRecovered: number; idrRequests: number; corruptReports: number; unitsLost: number; unitsReceived: number } } {
  const totals = research?.state === 'streaming' ? research.stats?.totals : undefined;
  if (!totals || typeof totals !== 'object') return {};
  const { framesLost, fecRecovered, idrRequests, corruptReports, unitsLost, unitsReceived } = totals;
  return { console: { framesLost, fecRecovered, idrRequests, corruptReports, unitsLost, unitsReceived } };
}
// The page tries at most four times, three seconds apart; a burst must not keep making sockets and certificates.
const MAX_RTC_OFFERS = 4;
const RTC_OFFER_WINDOW_MS = 12_000;
const USAGE_FLUSH_SECONDS = 5;
/**
 * A page can vanish without a word (a phone that changed networks, a laptop that went to sleep): nothing tells the
 * bridge, the connection looks alive for minutes, the console stays taken and a member's minutes go on counting. So
 * the bridge asks every connection for a sign of life (a WebSocket ping, which a browser answers by itself even in a
 * tab that is throttled) and closes one that has not been heard from for this long.
 */
const HEARTBEAT_MS = 5000;
const HEARTBEAT_DEAD_MS = 15_000;
/**
 * How long a running session is kept when the page's connection ends without a goodbye (a Wi-Fi blip, a phone that
 * changed networks), for the same person's page to take it back. The console stays occupied meanwhile, so it is short.
 */
const RESUME_GRACE_MS = 8000;
// Sound is played in turn and a late frame is concealed anyway, so it gets a shorter lifetime than video.
const RTC_SOUND_LIFETIME_MS = 40;
/**
 * A page that asks for a key frame within this long after the picture came back on a frame built on an older one
 * (pageRecovery 'corrupt-report') is counted as not having taken that frame: its decoder says so by asking.
 */
const PAGE_COMPLAINT_MS = 1000;

/** One more address the same bridge answers on, with its own token, TLS and trusted names (see BridgeOptions.also). */
export interface ExtraListener {
  host: string;
  port: number;
  /** Required: an extra address is for other devices, which must show it. */
  token: string;
  trustedHosts?: string[];
  tls?: { cert: string | Buffer; key: string | Buffer };
}

export interface BridgeOptions {
  host: string;
  port: number;
  /** How often a connection is asked for a sign of life, and after how long without one it is closed. Changed only by tests. */
  heartbeat?: { everyMs: number; deadMs: number };
  /** Optional on loopback. Required when `host` is anything else, and when a host name is trusted. */
  token?: string;
  /**
   * Host names under which this bridge is reached through a proxy on this computer (for example the HTTPS address
   * `tailscale serve` gives it). The bridge keeps listening on loopback; requests naming one of these hosts are
   * accepted as well. They come from other devices, so a token is then required for everything.
   */
  trustedHosts?: string[];
  /**
   * Serve HTTPS instead of HTTP with this certificate and key (PEM), for example the files `tailscale cert <name>` writes.
   * A browser decodes video only on a secure page, so a phone reaching the bridge over a private network needs this.
   * The WebSocket then runs over TLS as well (wss), on the same port.
   */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /**
   * More addresses this same bridge answers on, for example this computer's tailnet address with TLS and a token next to
   * the loopback address without. There is still one bridge: one client at a time across all of them, one console link,
   * one set of measurements.
   */
  also?: ExtraListener[];
  root: string;
  createLink: () => ConsoleLink;
  /** Where registered consoles are kept. Without it the /api/ endpoints are off. */
  store?: ConsoleStore;
  /** Measurements and settings of the stream (see /api/stream/). */
  research?: StreamResearch;
  /** Asks how the way to a tailnet client looks (direct or through a relay), to be kept with the run. Off without it. */
  pathProbe?: PathProbe;
  /** Handing the console over between this project's clients (see /api/handover). */
  handover?: Handover;
  /**
   * Put a stand-in for a worse network between this bridge and the page (linksim.ts): everything to and from the page
   * is delayed, held up now and then, and limited in rate. For trying things at a desk; off in normal use.
   */
  linkSim?: LinkSimProfile;
  /**
   * People who log in (accounts.ts). When set, a page must be logged in (or show the token) on EVERY address, loopback
   * included, and each person's minutes per day are counted and kept. Without it nothing changes: loopback needs nothing
   * and other addresses need the token.
   */
  accounts?: AccountStore;
  /** Where the scores of the mouse-feel study are kept (study-store.ts). */
  study?: StudyStore;
  /** Where each person's settings of the page are kept (settings-store.ts). */
  settings?: SettingsStore;
  /** Live reload for whoever is developing (see devreload.ts). Only offered on the loopback address, never to other devices. */
  devReload?: DevReload;
  /** What is running, for the page's small version line (GET /api/version). */
  version?: { number?: string; commit: string; subject: string; startedAt: string };
  /** Replaces network discovery and registration (for tests); the backups and the home folder of the owner's status view. */
  api?: Pick<ApiOptions, 'discover' | 'register' | 'psn' | 'session' | 'network' | 'wake' | 'home' | 'backups'>;
  log?: (line: string) => void;
  /**
   * The WebRTC data channel for the picture, sound and pads (on unless `enabled` is false). `dropOutgoing` throws away
   * that share of its datagrams, to try the recovery at a desk.
   */
  rtc?: { enabled?: boolean; dropOutgoing?: number };
  /** Test hook: when set, a client message {type:'e2e', ...} is passed to it. Off in normal use. */
  onE2eReport?: (report: unknown) => void;
  /**
   * EXPERIMENTAL, off by default ('keyframe'). What follows a frame the bridge left out on the way to the page:
   *  - 'keyframe': the console is asked for a key frame and nothing is sent until it comes (about 0.9 s on a real console);
   *  - 'corrupt-report': the console is told that the frames are missing, as it is for a loss on its own leg, and the
   *    picture goes on with the first frame built on one the page has (page-refs.ts). A key frame is still asked for
   *    when that does not come, when a frame reached the page in part, and when the page asks for one itself.
   * It needs a link that can report (ConsoleLink.reportMissing); with any other link this stays 'keyframe'.
   * Not tried on a real console.
   */
  pageRecovery?: 'keyframe' | 'corrupt-report';
  /**
   * TEST HOOK, never set in normal use: leave one frame out on purpose about every this many ms (not a key frame, and
   * not while the picture is still coming back from the last time), to measure how it comes back
   * (tools/snap-console.mjs --drop-every).
   */
  testDropFrameEveryMs?: number;
}

export interface Bridge {
  port: number;
  url: string;
  /** The other addresses (see BridgeOptions.also), in the order given. */
  also: Array<{ port: number; url: string }>;
  close(): Promise<void>;
}

/** What differs between the addresses the bridge answers on. */
interface Face {
  host: string;
  port: number;
  token: string | undefined;
  /** Host names reached through a proxy or the tailnet name (lower case). */
  trusted: string[];
  tls: { cert: string | Buffer; key: string | Buffer } | undefined;
  /** The port actually bound (differs from `port` when that is 0). */
  bound: number;
}

interface ClientOrigin {
  remote?: string | undefined;
  /** The address the request really came from (behind the proxy, what it says): kept with the account's plays. */
  ip?: string | undefined;
  local?: string | undefined;
  userAgent?: string | undefined;
  user?: PublicUser | null;
}

/** Only the attached socket can receive media or send input; the session survives its absence. */
interface AttachedClient {
  conn: WsConnection;
  from: ClientOrigin;
  sendJson(value: unknown): void;
  sendBinary(bytes: Uint8Array): void;
  readonly bufferedBytes: number;
  readonly rtc: RtcPeer | null;
  readonly rtcLive: boolean;
}

/**
 * What a player has left in a running session: the day's minutes (less the seconds not written down yet) or the time until
 * their bedtime (accounts.ts untilBedtime), whichever is less, and whether it is the bedtime that ends it.
 */
export function playLeft(accounts: AccountStore, name: string, unsaved: number): { seconds: number | null; bedtime: boolean } {
  const left = accounts.remainingSeconds(name);
  const minutes = left === null ? null : Math.max(0, left - unsaved);
  const bed = accounts.untilBedtime(name);
  if (bed !== null && (minutes === null || bed < minutes)) return { seconds: bed, bedtime: true };
  return { seconds: minutes, bedtime: false };
}

/** Who holds the console, for somebody else who finds it taken: their name (null without logins), since when, and their time left. */
export interface Holder {
  name: string | null;
  /** When the session began (ms since 1970). */
  since: number;
  /** Seconds left today for a person with a limit; null: no limit (or no logins). */
  remainingSeconds: number | null;
}

interface Session {
  client: AttachedClient | null;
  player: PublicUser | null;
  secret: string;
  holder(): Holder;
  streaming: boolean;
  /** stop() was called: the session is on its way out and only waits for the link to let go. */
  readonly ended: boolean;
  link: ConsoleLink;
  quality: QualityRequest;
  start(): Promise<void>;
  attach(client: AttachedClient): void;
  detach(client: AttachedClient): void;
  input(data: Uint8Array): void;
  requestKeyframe(): void;
  /** The page says its decoder needs a key frame. */
  pageAskedKeyframe(): void;
  stop(code?: number, reason?: string): Promise<void>;
}

function makeFace(l: { host: string; port: number; token?: string | undefined; trustedHosts?: string[] | undefined; tls?: { cert: string | Buffer; key: string | Buffer } | undefined }, accounts = false): Face {
  const loopbackOnly = l.host === '127.0.0.1' || l.host === 'localhost' || l.host === '::1';
  if (!loopbackOnly && !l.token && !accounts) throw new Error(`listening on ${l.host} (beyond this computer) requires a token: pass --token or leave --host out`);
  const trusted = (l.trustedHosts ?? []).map((h) => hostName(h)).filter(Boolean);
  if (trusted.length > 0 && !l.token && !accounts) throw new Error('trusting a host name lets other devices in through a proxy, which requires a token or a login');
  return { host: l.host, port: l.port, token: l.token, trusted, tls: l.tls, bound: l.port };
}

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export async function startBridge(opts: BridgeOptions): Promise<Bridge> {
  const log = opts.log ?? (() => {});
  const accounts = opts.accounts;
  const faces: Face[] = [
    makeFace(opts, !!accounts),
    ...(opts.also ?? []).map((l) => {
      if (!l.token && !accounts) throw new Error('an extra address is for other devices and needs a token');
      return makeFace(l, !!accounts);
    }),
  ];
  let active: Session | null = null;
  let closing = false;
  const connections = new Set<WsConnection>();
  // Said where whoever started it reads it: this changes what the console is asked, and nobody has seen a console answer.
  if (opts.pageRecovery === 'corrupt-report') log('EXPERIMENT (page recovery: corrupt-report): after a frame is left out on the way to the page the console is told which frames are missing, instead of being asked for a key frame. Not tried on a real console.');
  if (opts.testDropFrameEveryMs !== undefined && opts.testDropFrameEveryMs > 0) log(`TEST HOOK: one frame is left out on purpose about every ${opts.testDropFrameEveryMs} ms`);

  /** One HTTP(S) server for one address: the same page, API and WebSocket, with that address's own rules. */
  const serverFor = (face: Face): http.Server => {
    /** Was the request sent to an address this bridge answers to? (Keeps a web page from reaching it under another name.) */
    const hostOk = (host: string | undefined): boolean => hostAllowed(host, { bound: face.host, port: face.bound, trusted: face.trusted });
    const handle: http.RequestListener = (req, res) => {
      if (!hostOk(req.headers.host)) return send(res, 421, { 'Content-Type': 'text/plain' }, 'Misdirected request');
      // Only a name the person trusted is sent on (never whatever the request says), and only to the same path.
      if (isPlainViaProxy(req) && face.trusted.includes(hostName(req.headers.host)) && (req.url ?? '/').startsWith('/')) {
        return send(res, 308, { 'Content-Type': 'text/plain', Location: `https://${hostName(req.headers.host)}${req.url ?? '/'}`, 'Cache-Control': 'no-store' }, 'Use https');
      }
      if (opts.store && (req.url ?? '').startsWith('/api/')) {
        const api: ApiOptions = { store: opts.store, ...(face.token !== undefined ? { token: face.token } : {}), ...(accounts ? { accounts } : {}), ...(opts.version ? { version: opts.version } : {}), ...(opts.research ? { research: opts.research } : {}), ...(opts.handover ? { handover: opts.handover } : {}), ...(opts.study ? { study: opts.study } : {}), ...(opts.settings ? { settings: opts.settings } : {}), ...(face.trusted.length ? { trustedHosts: face.trusted } : {}), playing: () => (active && !active.ended ? active.holder() : null), ...opts.api, log };
        void handleApi(req, res, api).catch(() => send(res, 500, { 'Content-Type': 'text/plain' }, 'error'));
        return;
      }
      if (opts.devReload && face.host === '127.0.0.1' && req.method === 'GET' && (req.url ?? '').startsWith('/__dev/events') && !accounts) return opts.devReload.handle(req, res);
      void handleStatic(req, res, opts.root);
    };
    // Both kinds of server emit 'upgrade' for the WebSocket handshake, so everything below works for either.
    const server: http.Server = face.tls ? https.createServer({ cert: face.tls.cert, key: face.tls.key }, handle) : http.createServer(handle);
    server.on('upgrade', (req, socket, head) => {
      if (closing) return void socket.destroy();
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') return void socket.destroy();
      if (!hostOk(req.headers.host)) return void socket.end('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n');
      // Same-origin only (or a trusted host name). Browsers always send Origin on WebSocket handshakes.
      if (!originAllowed(req.headers.origin, req.headers.host, face.trusted)) return void socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      const conn = acceptUpgrade(req, socket, head, MAX_MESSAGE_BYTES);
      if (conn) {
        connections.add(conn);
        const net = socket as { remoteAddress?: string; localAddress?: string };
        handleClient(conn, { remote: net.remoteAddress, ip: req.socket ? clientAddress(req) : net.remoteAddress, local: net.localAddress, userAgent: req.headers['user-agent'], user: accounts ? userOf(req, accounts) : null }, face);
      }
    });
    return server;
  };

  function createSession(first: AttachedClient, player: PublicUser | null, msg: Extract<ClientControl, { type: 'hello' }>): Session {
    const lang = langOf(msg.lang);
    const link = opts.createLink();
    let unsaved = 0;
    /** Seconds of this game counted on the player's time, for the owner's list of games played. */
    let played = 0;
    let quotaTick = 0;
    let lastSeq = 0;
    let lastClientSeq = 0;
    let lastPad = emptyPadState();
    let lastInputAt = Date.now();
    let padWindowStart = Date.now();
    let padWindowCount = 0;
    const lastPadWire = { buttons: 0, l2: 0, r2: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
    const counters = { frames: 0, bytes: 0, dropped: 0 };
    let dropStreak = false;
    // The experiment (BridgeOptions.pageRecovery): which frames the page has, when the link can be told what it lacks.
    const pageRefs = opts.pageRecovery === 'corrupt-report' && typeof link.reportMissing === 'function' ? new PageRefs() : null;
    // Measured whichever way the picture comes back, so that the two ways can be compared.
    const gaps = new GapMeter();
    const recovery = { mode: pageRefs ? 'corrupt-report' : 'keyframe', gaps: 0, frames: 0, reports: 0, onReference: 0, onKeyframe: 0, fellBack: 0, pageAsked: 0, pageAskedAfterReference: 0 };
    /** Why a frame is left out when nothing was left out just before it: the page came back after a break, or else lacks what the frame builds on. */
    let waitCause: GapCause = 'reference';
    let resumedOnReferenceAt: number | null = null;
    const testDropEveryMs = opts.testDropFrameEveryMs !== undefined && opts.testDropFrameEveryMs > 0 ? opts.testDropFrameEveryMs : 0;
    let nextTestDropAt: number | null = null;
    let backlog = new Backlog();
    let backlogTransport: WsConnection | RtcPeer | null = null;
    let keyframeRequestedAt: number | null = null;
    let keyframeNeeded = false;
    let partNo = 0;
    let soundNo = 0;
    let audioHeader: LinkAudioHeader | null = null;
    let lastFrom = first.from;
    const timers: ReturnType<typeof setInterval>[] = [];
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let stopping: Promise<void> | null = null;
    const sendJson = (value: unknown): void => session.client?.sendJson(value);
    const sendReady = (resumed = false): void => sendJson({ type: 'ready', link: link.name, quality: session.quality, resume: session.secret, ...(resumed ? { resumed: true } : {}) });
    const overBudget = (client: AttachedClient): boolean => {
      const transport = client.rtcLive && client.rtc ? client.rtc : client.conn;
      // A new socket or a change of transport has its own queue and delivery rate.
      if (transport !== backlogTransport) {
        backlogTransport = transport;
        backlog = new Backlog();
      }
      // The data channel counts what is not acknowledged yet: a round trip's worth of it is the usual state, not a queue.
      return backlog.sample(client.bufferedBytes, performance.now(), transport === client.rtc ? client.rtc.stats.srttMs : 0);
    };

    const flushUsage = (): void => {
      if (player && accounts && unsaved > 0) accounts.addUsage(player.name, unsaved);
      unsaved = 0;
    };
    /** The picture is back after frames were left out: counted for the page's readout and kept with the run. */
    const noteGap = (gap: PageGap, now: number): void => {
      recovery.gaps++;
      recovery.frames += gap.frames;
      recovery.reports += gap.reports;
      if (gap.resumedOn === 'reference') recovery.onReference++;
      else recovery.onKeyframe++;
      if (gap.fellBack) recovery.fellBack++;
      resumedOnReferenceAt = gap.resumedOn === 'reference' ? now : null;
      opts.research?.addPageGap(gap);
    };
    const release = (): void => {
      if (!isNeutral(lastPad)) {
        lastPad = emptyPadState();
        for (const key of Object.keys(lastPadWire) as Array<keyof typeof lastPadWire>) lastPadWire[key] = 0;
        link.sendPad(++lastSeq, lastPad);
      }
    };
    const notePath = async (ms: number): Promise<void> => {
      if (!opts.pathProbe || !opts.research || !lastFrom.remote || classifyClient(lastFrom.remote, lastFrom.local) !== 'tailnet') return;
      const found = await probeWithin(opts.pathProbe, lastFrom.remote, ms);
      if (found) opts.research.notePath(found);
    };

    const startedAt = Date.now();
    const session: Session = {
      client: first,
      player,
      secret: randomBytes(16).toString('hex'),
      holder() {
        return { name: player?.name ?? null, since: startedAt, remainingSeconds: player && accounts ? playLeft(accounts, player.name, unsaved).seconds : null };
      },
      streaming: false,
      get ended() {
        return stopped;
      },
      link,
      quality: (msg.quality !== undefined ? parseQuality(msg.quality) : null) ?? DEFAULT_QUALITY,
      attach(client) {
        if (graceTimer) clearTimeout(graceTimer);
        graceTimer = null;
        session.client = client;
        lastFrom = client.from;
        dropStreak = true;
        // What was thrown away meanwhile never reached this page, and its decoder starts afresh: only a key frame helps.
        pageRefs?.forget();
        waitCause = 'attach';
        gaps.cancel(); // a gap the page before was in is not one anybody saw the end of
        sendReady(true);
        if (audioHeader) sendJson({ type: 'audio', ...audioHeader });
        session.requestKeyframe();
      },
      detach(client) {
        if (session.client !== client || stopped) return;
        session.client = null;
        // Neither may keep the session from ending: a throw here would leave it active for good, and nobody could connect.
        try {
          release();
          flushUsage(); // what was played is written down now, not at the end of the grace time
        } catch (e) {
          log(`client: ${String((e as Error)?.message ?? e)}`);
        }
        // Missing media is discarded, and the next attachment needs a key frame to decode what follows.
        dropStreak = true;
        if (!session.streaming || closing) return void session.stop();
        graceTimer = setTimeout(() => void session.stop(), RESUME_GRACE_MS);
      },
      stop(code = 1000, reason = 'session ended') {
        if (stopping) return stopping;
        stopped = true;
        session.streaming = false;
        if (graceTimer) clearTimeout(graceTimer);
        graceTimer = null;
        timers.forEach(clearInterval);
        try {
          flushUsage();
          if (player && accounts) accounts.recordPlay(player.name, startedAt, played, { ip: first.from.ip, userAgent: first.from.userAgent });
          release();
        } catch (e) {
          log(`client: ${String((e as Error)?.message ?? e)}`);
        }
        const client = session.client;
        session.client = null;
        client?.conn.close(code, reason);
        // What the way to the page was like is only a note for the record: it is not waited for (it can take a second and
        // a half, and a page that says goodbye and connects again at once, as a change of quality does, must find the slot free).
        void notePath(1500).catch(() => {});
        // Keep the slot reserved until the old link has stopped, including when another hello arrives during shutdown.
        stopping = (async () => {
          try {
            await link.stop();
          } catch (e) {
            log(String(e));
          } finally {
            if (active === session) active = null;
            log('client disconnected');
          }
        })();
        return stopping;
      },
      input(data) {
        if (stopped) return;
        lastInputAt = Date.now();
        if (data[0] !== MSG.PAD) return;
        const now = Date.now();
        if (now - padWindowStart >= 1000) {
          padWindowStart = now;
          padWindowCount = 0;
        }
        if (++padWindowCount > MAX_PADS_PER_SECOND) return;
        const pad = decodePad(data);
        if (!pad || pad.seq <= lastClientSeq) return;
        lastClientSeq = pad.seq;
        lastSeq = pad.seq;
        lastPad = pad.state;
        lastPadWire.buttons = pad.state.buttons;
        lastPadWire.l2 = pad.state.l2;
        lastPadWire.r2 = pad.state.r2;
        lastPadWire.lx = Math.round(pad.state.leftX * 32767);
        lastPadWire.ly = Math.round(pad.state.leftY * 32767);
        lastPadWire.rx = Math.round(pad.state.rightX * 32767);
        lastPadWire.ry = Math.round(pad.state.rightY * 32767);
        link.sendPad(pad.seq, pad.state);
      },
      requestKeyframe() {
        if (stopped) return;
        keyframeNeeded = true;
        const client = session.client;
        if (!client) return;
        const now = performance.now();
        if (keyframeRequestedAt !== null && now - keyframeRequestedAt < KEYFRAME_REQUEST_TIMEOUT_MS) return;
        // Into a queue that is too long a key frame would only be left out again. But the console takes its time to make
        // one: when what waits will have left by then, asking now saves that time without a picture.
        if (overBudget(client) && backlog.drainMs(client.bufferedBytes) > KEYFRAME_ARRIVES_MS) return;
        keyframeRequestedAt = now;
        link.requestKeyframe();
      },
      pageAskedKeyframe() {
        if (stopped) return;
        recovery.pageAsked++;
        // Right after the picture came back without a key frame: the page's decoder did not take that frame. Once per time.
        const afterReference = resumedOnReferenceAt !== null && performance.now() - resumedOnReferenceAt <= PAGE_COMPLAINT_MS;
        if (afterReference) recovery.pageAskedAfterReference++;
        resumedOnReferenceAt = null;
        opts.research?.notePageKeyframe(afterReference);
        // The page drops everything up to a key frame from here on, whatever the bridge thinks it has: a real request.
        session.requestKeyframe();
      },
      async start() {
        try {
          await link.start({
            onVideo: (f) => {
              if (stopped) return;
              // Even a discarded key frame finishes the console's answer to the previous request.
              if (f.header.key) {
                keyframeRequestedAt = null;
                keyframeNeeded = false;
              }
              const client = session.client;
              if (!client) return;
              const now = performance.now();
              const frame: PageFrame = { index: (f.index ?? f.header.frameId) & 0xffff, ref: f.header.key ? null : (f.ref ?? null), key: f.header.key };
              const leaveOut = (cause: GapCause): void => {
                counters.dropped++;
                gaps.leftOut(now, cause);
                if (!pageRefs) {
                  // Dropping a frame breaks every dependent one, so wait for a key frame before sending again.
                  dropStreak = true;
                  return session.requestKeyframe();
                }
                // A frame that went out in part: the page waits for the rest, gives it up and then waits for a key frame by
                // itself (PartAssembler, VideoPlayer.lost). Nothing built on an older frame would be shown before that.
                if (cause === 'piece') pageRefs.forget();
                const answer = pageRefs.leftOut(frame, now);
                let keyframe = answer.keyframe;
                if (answer.report) {
                  if (link.reportMissing!(answer.report.start, answer.report.end)) gaps.reported();
                  else {
                    // The console was not told, so it goes on building on what the page lacks.
                    pageRefs.forget();
                    keyframe = true;
                  }
                }
                if (keyframe) {
                  // Counted as giving up only where the cheaper way was there to be tried.
                  if (gaps.cause !== 'attach' && gaps.cause !== 'piece') gaps.fellBack();
                  session.requestKeyframe();
                }
              };
              if (overBudget(client)) return leaveOut('backlog');
              // A frame the page cannot decode: with references known, one that builds on a frame the page was not sent;
              // without, every frame after one left out, up to the next key frame.
              if (pageRefs ? !pageRefs.usable(frame) : !f.header.key && dropStreak) return leaveOut(waitCause);
              if (testDropEveryMs > 0) {
                // The test hook: a frame that would have been sent. Counted from the first frame of the session.
                nextTestDropAt ??= now + testDropEveryMs;
                if (!f.header.key && !gaps.open && now >= nextTestDropAt) {
                  nextTestDropAt = now + testDropEveryMs;
                  return leaveOut('test');
                }
              }
              if (keyframeNeeded) session.requestKeyframe();
              dropStreak = false;
              const bytes = encodeVideo(f.header, f.data);
              if (client.rtcLive && client.rtc) {
                let ok = true;
                let accepted = 0;
                for (const part of encodeParts(bytes, partNo++)) {
                  if (client.rtc.send(part, RTC_VIDEO_LIFETIME_MS)) accepted += part.length;
                  else ok = false;
                }
                backlog.wrote(accepted, f.header.key && ok);
                if (!ok) return leaveOut('piece');
              } else {
                client.sendBinary(bytes);
                backlog.wrote(bytes.length, f.header.key);
              }
              pageRefs?.sent(frame);
              waitCause = 'reference';
              const gap = gaps.sent(now, f.header.key);
              if (gap) noteGap(gap, now);
              counters.frames++;
              counters.bytes += bytes.length;
            },
            onAudioHeader: (h) => {
              if (stopped) return;
              audioHeader = h;
              sendJson({ type: 'audio', ...h });
            },
            onAudio: (frame) => {
              const client = session.client;
              if (stopped || !client || overBudget(client)) return;
              if (keyframeNeeded) session.requestKeyframe();
              if (client.rtcLive && client.rtc) {
                const bytes = encodeSound(soundNo++, encodeAudio(frame));
                if (client.rtc.send(bytes, RTC_SOUND_LIFETIME_MS)) backlog.wrote(bytes.length);
              } else {
                const bytes = encodeAudio(frame);
                client.sendBinary(bytes);
                backlog.wrote(bytes.length);
              }
            },
            onRumble: (strong, weak) => {
              // On the WebSocket even when the picture goes over the data channel: it is ordered and loses nothing.
              if (!stopped) session.client?.sendBinary(encodeRumble(strong, weak));
            },
            onStatus: (s) => {
              if (stopped) return;
              if (s.state !== 'closed') return sendJson({ type: 'status', state: s.state, detail: s.detail });
              sendJson({ type: 'error', code: 'link-closed', message: s.detail ?? 'the connection to the console ended' });
              void session.stop(1000, 'link closed');
            },
          }, session.quality, {
            ...(typeof msg.console === 'string' && /^[0-9a-f]{12}$/i.test(msg.console) ? { mac: msg.console.toLowerCase() } : {}),
            locked: msg.lock === true, lang, user: accounts ? (player?.name ?? 'owner') : 'local',
          });
        } catch (e) {
          sendJson({ type: 'error', code: 'link', message: String((e as Error).message ?? e) });
          return session.stop(1011, 'link failed');
        }
        // A page that left before streaming never gets a grace period or any once-a-second work.
        if (stopped) return void await link.stop().catch(() => {});
        session.streaming = true;
        sendReady();
        log(`client connected, link=${link.name}${opts.pageRecovery === 'corrupt-report' && !pageRefs ? ' (page recovery stays "keyframe": this link cannot report missing frames)' : ''}`);
        opts.research?.setClient({ kind: classifyClient(first.from.remote, first.from.local), device: coarseDevice(first.from.userAgent) });
        opts.research?.setPageRecovery(pageRefs ? 'corrupt-report' : 'keyframe');
        timers.push(setTimeout(() => void notePath(4000), 10_000));
        timers.push(setInterval(() => {
          if (player && accounts) {
            // The console stays occupied during grace, so its seconds keep counting on the same quota timer.
            unsaved++;
            played++;
            if (unsaved >= USAGE_FLUSH_SECONDS) flushUsage();
            const { seconds: remaining, bedtime } = playLeft(accounts, player.name, unsaved);
            quotaTick++;
            if (quotaTick % 5 === 1 || (remaining !== null && remaining <= 60)) sendJson({ type: 'quota', remainingSeconds: remaining, dailyMinutes: accounts.get(player.name)?.dailyMinutes ?? null, ...(bedtime ? { bedtime: true } : {}) });
            if (remaining === 0) {
              sendJson({ type: 'error', code: 'quota-ended', message: bedtime ? translate(lang, 'It is bedtime: the hours to play have ended for today') : translate(lang, 'Your time for today has ended') });
              return void session.stop(4403, bedtime ? 'bedtime' : 'no time left today');
            }
          }
          const client = session.client;
          sendJson({
            type: 'stats', link: link.name, fps: counters.frames,
            kbps: Math.round((counters.bytes * 8) / 1000), dropped: counters.dropped,
            transport: client?.rtcLive ? 'udp' : 'tcp',
            ...(client?.rtc ? { rtc: client.rtc.stats } : {}),
            padsPerSecond: padWindowCount, lastPad: { ...lastPadWire },
            // Since the session began, not per second: how the picture came back after frames were left out (page-refs.ts).
            recovery: { ...recovery },
            // The console's leg (only a real console has it; since the stream began): the page's stats overlay shows it.
            ...consoleCounters(opts.research),
          });
          opts.research?.addLeg({ frames: counters.frames, kbps: Math.round((counters.bytes * 8) / 1000), dropped: counters.dropped });
          counters.frames = 0;
          counters.bytes = 0;
          counters.dropped = 0;
          padWindowCount = 0;
        }, 1000), setInterval(() => {
          if (Date.now() - lastInputAt > SILENCE_MS) release();
        }, 500));
      },
    };
    return session;
  }

  function handleClient(conn: WsConnection, from: ClientOrigin, face: Face): void {
    let authed = false;
    let authenticating = false;
    let session: Session | null = null;
    let closed = false;
    let rtc: RtcPeer | null = null;
    let rtcLive = false;
    let rtcGeneration = 0;
    let rtcOffers: number[] = [];
    const sendJson = (o: unknown): void => conn.sendText(JSON.stringify(o));
    // Delayed media belongs to this socket, so closing it also discards every queued byte.
    const down = opts.linkSim ? new DelayLine<Uint8Array>(opts.linkSim.down, (bytes) => void (closed || conn.sendBinary(bytes))) : null;
    const up = opts.linkSim ? new DelayLine<string | Uint8Array>(opts.linkSim.up, (data) => received(data)) : null;
    const sendBinary = (bytes: Uint8Array): void => (down ? down.push(bytes, bytes.length) : conn.sendBinary(bytes));
    const client: AttachedClient = {
      conn, from, sendJson, sendBinary,
      get bufferedBytes() { return rtcLive && rtc ? rtc.bufferedBytes : conn.bufferedBytes + (down?.queuedBytes ?? 0); },
      get rtc() { return rtc; },
      get rtcLive() { return rtcLive; },
    };
    const authTimer = setTimeout(() => {
      if (!authed) conn.close(4401, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    const heartbeat = setInterval(() => {
      if (Date.now() - conn.heardAt > (opts.heartbeat?.deadMs ?? HEARTBEAT_DEAD_MS)) return conn.close(1001, 'no sign of life');
      conn.ping();
    }, opts.heartbeat?.everyMs ?? HEARTBEAT_MS);
    heartbeat.unref();
    conn.onClose = () => {
      if (closed) return;
      closed = true;
      connections.delete(conn);
      clearTimeout(authTimer);
      clearInterval(heartbeat);
      down?.close();
      up?.close();
      const peer = rtc;
      rtc = null;
      rtcLive = false;
      peer?.close();
      session?.detach(client);
    };

    async function authenticate(msg: ClientControl): Promise<void> {
      const lang = langOf((msg as { lang?: unknown }).lang);
      const tokenGiven = face.token !== undefined && typeof msg.token === 'string' && timingSafeEqual(sha(msg.token), sha(face.token));
      // A resume secret never replaces the address's usual authentication or a person's daily limit.
      const allowed = accounts ? !!from.user || tokenGiven : face.token === undefined || tokenGiven;
      if (msg.type !== 'hello' || !allowed) {
        sendJson({ type: 'error', code: 'unauthorized', message: accounts ? 'log in first' : 'bad token' });
        return conn.close(4401, 'unauthorized');
      }
      const player = accounts && from.user && !tokenGiven ? from.user : null;
      if (player && accounts && accounts.remainingSeconds(player.name) === 0) {
        sendJson({ type: 'error', code: 'quota-exhausted', message: translate(lang, 'You have used all your time for today') });
        return conn.close(4403, 'no time left today');
      }
      const hours = player && accounts ? accounts.allowedNow(player.name) : { ok: true as const };
      if (!hours.ok) {
        // The owner chose the hours in which this member may start (accounts.ts setHours); a stream already running is not cut.
        sendJson({ type: 'error', code: 'outside-hours', message: translate(lang, 'You can play between {from} and {to}.', { from: hours.from, to: hours.to }) });
        return conn.close(4403, 'outside the hours to play');
      }
      if (active) {
        const held = active;
        const samePlayer = held.player?.name === player?.name;
        const secretMatches = typeof msg.resume === 'string' && timingSafeEqual(sha(msg.resume), sha(held.secret));
        if (held.ended && samePlayer) {
          // The same person's session on its way out already (a goodbye just before this hello: a change of quality
          // connects again at once): this one waits until the console is let go and then goes on as if nothing were held.
          // Somebody else still finds the console taken, as before: the person whose session it was may be coming back.
          await held.stop();
          if (closed) return;
        } else if (held.streaming && samePlayer && secretMatches && !closing) {
          // The secret was given to one connection only, so whoever shows it (after the usual login or token, as the same
          // person) is the page this session belongs to. Its old connection may still look alive here: a phone that
          // changed networks tells the bridge nothing, and the page notices long before the bridge does. That one is
          // closed and this one takes its place. (Refusing it as "busy" locked the page out of its own session.)
          held.client?.conn.close(1000, 'the same page connected again');
          authed = true;
          clearTimeout(authTimer);
          session = held;
          held.attach(client);
          return;
        }
        // In its grace time, for the same person: the page was loaded again (no secret) and starts afresh, what is held
        // being theirs to end; or it asks for a session back with a secret that is not this one's, which is refused
        // (see below). Without logins everybody who got this far is the one holder of the token. Anybody else, and
        // anybody at all while a page is attached, finds the console taken.
        const inGrace = !held.client && held.streaming;
        if (held.ended && samePlayer) {
          /* gone by now: see above */
        } else if (inGrace && samePlayer && typeof msg.resume !== 'string') await held.stop();
        else if (inGrace && samePlayer) {
          sendJson({ type: 'error', code: 'resume-gone', message: 'the session cannot be taken back' });
          return conn.close(4410, 'no session to resume');
        } else {
          // Who has it, so that the person who finds it taken knows whom to ask (the family sees each other's names anyway).
          sendJson({ type: 'error', code: 'busy', message: 'another client is connected', holder: held.holder() });
          return conn.close(4409, 'busy');
        }
      }
      if (closed || closing) return conn.close(1001, 'bridge closing');
      if (typeof msg.resume === 'string') {
        // Asked to take back a session that is gone (the grace time passed, or the bridge started again): refused, and
        // nothing is started in its place. A fresh session behind the page's back would be a session request the page
        // may not wait for, and a console that accepted one that is then abandoned says "in use" for half a minute.
        sendJson({ type: 'error', code: 'resume-gone', message: 'the session cannot be taken back' });
        return conn.close(4410, 'no session to resume');
      }
      if (active) {
        sendJson({ type: 'error', code: 'busy', message: 'another client is connected', holder: active.holder() });
        return conn.close(4409, 'busy');
      }
      authed = true;
      clearTimeout(authTimer);
      session = createSession(client, player, msg);
      active = session;
      await session.start();
    }

    conn.onMessage = (data) => {
      if (up) up.push(typeof data === 'string' ? data : Uint8Array.from(data), data.length);
      else received(data);
    };

    async function startRtc(sdp: string): Promise<void> {
      if (opts.rtc?.enabled === false) return sendJson({ type: 'rtc-answer', error: 'off' });
      const now = Date.now();
      rtcOffers = rtcOffers.filter((at) => now - at < RTC_OFFER_WINDOW_MS);
      if (rtcOffers.length >= MAX_RTC_OFFERS) return sendJson({ type: 'rtc-answer', error: 'too many offers' });
      rtcOffers.push(now);
      const generation = ++rtcGeneration;
      rtc?.close();
      rtc = null;
      const loopbackOnly = (face.host === '127.0.0.1' || face.host === '::1' || face.host === 'localhost') && face.trusted.length === 0;
      const place = rtcPlace({ local: from.local, remote: from.remote, loopbackOnly });
      const peer = await RtcPeer.start({ offer: sdp, ...place, port: face.bound, log, ...(opts.rtc?.dropOutgoing ? { dropOutgoing: opts.rtc.dropOutgoing } : {}) });
      // A newer offer may have started while this socket was binding; its answer is the only one the page can use.
      if (closed || generation !== rtcGeneration) return peer?.close();
      if (!peer) return sendJson({ type: 'rtc-answer', error: 'could not answer the offer' });
      rtc = peer;
      peer.onMessage = (d) => {
        if (rtc !== peer) return;
        if (!rtcLive) {
          rtcLive = true;
          log(`picture over the data channel (udp ${peer.port})`);
          opts.research?.noteTransport('udp');
        }
        received(d, true);
      };
      peer.onClose = (reason) => {
        if (rtc !== peer) return;
        rtc = null;
        if (rtcLive) {
          rtcLive = false;
          session?.requestKeyframe();
          opts.research?.noteTransport('tcp');
          if (!closed) sendJson({ type: 'status', state: 'rtc', detail: `closed: ${reason}` });
        }
      };
      sendJson({ type: 'rtc-answer', sdp: peer.answer });
    }

    function received(data: string | Uint8Array, viaRtc = false): void {
      if (closed) return;
      if (typeof data === 'string') {
        let msg: ClientControl;
        try {
          msg = JSON.parse(data) as ClientControl;
        } catch {
          return;
        }
        // Valid JSON need not be an object; rejecting it here prevents a field read from ending the bridge.
        if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
          if (!authed) {
            sendJson({ type: 'error', code: 'unauthorized', message: 'not a message' });
            conn.close(4401, 'unauthorized');
          }
          return;
        }
        if (!authed) {
          if (authenticating) return;
          authenticating = true;
          return void authenticate(msg).catch((e: unknown) => {
            log(`client: the hello failed (${String((e as Error)?.message ?? e)})`);
            conn.close(1011, 'error');
          });
        }
        if (!session || session.client !== client) return;
        if (msg.type === 'quality') {
          const q = parseQuality(msg);
          if (!q) return sendJson({ type: 'error', code: 'bad-quality', message: 'invalid quality request' });
          session.link.setQuality(q);
          session.quality = q;
          sendJson({ type: 'status', state: 'quality', detail: JSON.stringify(q) });
        } else if (msg.type === 'keyframe') session.pageAskedKeyframe();
        else if (msg.type === 'lock') session.link.setLocked?.(msg.locked === true);
        else if (msg.type === 'display') opts.research?.addDisplay(msg);
        else if (msg.type === 'rtc-offer') {
          void startRtc(typeof msg.sdp === 'string' ? msg.sdp : '').catch((e: unknown) => log(`rtc: could not answer (${String((e as Error)?.message ?? e)})`));
        } else if (msg.type === 'bye') void session.stop(1000, 'bye');
        else if ((msg as { type?: string }).type === 'e2e' && opts.onE2eReport) opts.onE2eReport(msg);
        return;
      }
      if (!authed || !session || session.client !== client) return;
      session.input(data);
      if (data[0] === MSG.PING) {
        const t = decodePing(data);
        if (t === null) return;
        if (viaRtc && rtc) rtc.send(encodePong(t, Date.now()), 0);
        else sendBinary(encodePong(t, Date.now()));
      }
    }
  }

  for (const face of faces) {
    if (face.port === 0) continue;
    const probeHost = probeHostFor(face.host);
    if (await portInUse(probeHost, face.port)) {
      throw new Error(`port ${face.port} on ${probeHost} is already in use by another program. Choose another one with --port.`);
    }
  }
  const servers: http.Server[] = [];
  try {
    for (const face of faces) {
      const server = serverFor(face);
      await new Promise<void>((resolve, reject) => {
        server.once('error', (error) => reject(explainListenError(error as NodeJS.ErrnoException, face.host, face.port)));
        server.listen(face.port, face.host, resolve);
      });
      face.bound = (server.address() as AddressInfo).port;
      servers.push(server);
    }
  } catch (error) {
    // One address failed: do not leave the ones that did start running.
    for (const server of servers) server.close();
    throw error;
  }
  const urlOf = (face: Face): string => `${face.tls ? 'https' : 'http'}://${face.host === '0.0.0.0' ? '127.0.0.1' : face.host}:${face.bound}/`;
  return {
    port: faces[0]!.bound,
    url: urlOf(faces[0]!),
    also: faces.slice(1).map((f) => ({ port: f.bound, url: urlOf(f) })),
    close: async () => {
      closing = true;
      opts.devReload?.close();
      // Upgraded sockets are not tracked by http.Server, so close every WebSocket ourselves.
      for (const c of [...connections]) c.close(1001, 'bridge closing');
      await active?.stop();
      for (const server of servers) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}
