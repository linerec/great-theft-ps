// SPDX-License-Identifier: AGPL-3.0-only
//
// What the owner's status view shows (GET /api/owner/status, owner only): what runs and whether a newer version waits,
// what the updater wrote last, the commits it refused, whether the console answers, who plays now, today's minutes, the
// last backup, and the facts of the request itself for the install check (HTTPS through the proxy, the address the proxy
// passes on, the host name).
//
// Only reads. The updater (tools/supervise.mjs) is not asked anything: its two files in GTP_HOME are read as they are,
// `deploy.log` (one line per thing it did, "[time] text") and `bad-commits.txt` (one refused commit per line). Lines are
// shortened and anything that looks like a token is blanked before they leave, so the view shows no more than the owner
// already sees.

import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';

import { credentialFromStoredKey, type DiscoveredHost } from '../console/discovery.ts';
import type { ConsoleStore } from '../console/store.ts';
import type { AccountStore } from './accounts.ts';
import { isSecure } from './auth-api.ts';
import { hostName } from './static.ts';

/** The last lines of a file, without reading more than its end (deploy.log grows for as long as the server runs). */
function tail(file: string, lines: number, maxBytes = 64 * 1024): string[] {
  if (!existsSync(file)) return [];
  const size = statSync(file).size;
  const text = readFileSync(file).subarray(Math.max(0, size - maxBytes)).toString('utf8');
  return text.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-lines);
}

/** A log line as the page may show it: no token or passphrase in it, and not endless. */
export function redact(line: string): string {
  return line
    .replace(/(--token[ =])\S+/g, '$1***')
    .replace(/([#?&](?:token|invite)=)[^\s&]+/g, '$1***')
    .replace(/(PASSPHRASE=)\S+/gi, '$1***')
    .slice(0, 300);
}

export interface DeployState {
  /** False when there is no updater here (no deploy.log): then nothing is known about updates. */
  supervised: boolean;
  /** The last lines of deploy.log, newest last. */
  log: string[];
  /** Short hashes of the commits the updater would not take, newest last. */
  refused: string[];
  /** A newer version that waits, and why; null when none waits (as far as the log says). */
  waiting: { commit: string; why: 'playing' } | null;
}

/** What the updater's files say. A version waits when its last word about one is "waiting" and nothing restarted since. */
export function readDeploy(home: string, lines = 5): DeployState {
  const logFile = path.join(home, 'deploy.log');
  const supervised = existsSync(logFile);
  const recent = tail(logFile, 200);
  let waiting: DeployState['waiting'] = null;
  for (const line of recent) {
    const wait = /a new version \(([0-9a-f]{7,40})\) is waiting for the stream to end|([0-9a-f]{7,40}) starts fine, but someone began playing/.exec(line);
    if (wait) waiting = { commit: (wait[1] ?? wait[2])!.slice(0, 8), why: 'playing' };
    else if (/now on [0-9a-f]+: restarting|starting the bridge|^\[[^\]]*\] on [0-9a-f]+, branch /.test(line)) waiting = null;
  }
  const badFile = path.join(home, 'bad-commits.txt');
  const refused = existsSync(badFile) ? readFileSync(badFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[0-9a-f]{7,40}$/.test(l)).slice(-5).map((c) => c.slice(0, 8)) : [];
  return { supervised, log: recent.slice(-lines).map(redact), refused, waiting };
}

/** What the request itself says about the way it came, for the install check. Nothing is changed by it. */
export interface RequestFacts {
  /** Came over HTTPS (to the bridge, or to a proxy on this computer that said so). */
  secure: boolean;
  /** Came from a program on this computer (the proxy, or a browser on the server itself). */
  fromThisComputer: boolean;
  /** The proxy said whom it passes on (X-Real-IP), so wrong logins are slowed down per visitor. */
  realIp: boolean;
  /** The host name asked for (no port). */
  host: string;
  /** A name given with --trust-host. */
  hostTrusted: boolean;
  /** A loopback name: the page was opened on the server itself. */
  hostLocal: boolean;
}

export function requestFacts(req: IncomingMessage, trustedHosts: readonly string[]): RequestFacts {
  const remote = req.socket.remoteAddress ?? '';
  const fromThisComputer = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const host = hostName(String(req.headers.host ?? ''));
  return {
    secure: isSecure(req),
    fromThisComputer,
    realIp: fromThisComputer && String(req.headers['x-real-ip'] ?? '').trim() !== '',
    host,
    hostTrusted: trustedHosts.map((h) => hostName(h)).includes(host),
    hostLocal: host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1',
  };
}

export interface ConsoleFact {
  name: string;
  /** What it answered just now: on, in rest mode, or nothing. */
  state: 'ready' | 'standby' | 'absent';
  /** The stored registration can make the wake-up datagram. */
  canWake: boolean;
}

/** Asks each registered console whether it is there (as GET /api/discover does), all at once and briefly. */
export async function consoleFacts(store: ConsoleStore, discover: (o: { hosts?: string[]; timeoutMs?: number }) => Promise<{ hosts: DiscoveredHost[] }>): Promise<ConsoleFact[]> {
  return Promise.all(
    store.list().map(async (c) => {
      const found = await discover({ hosts: [c.host], timeoutMs: 1500 }).then((r) => r.hosts[0]).catch(() => undefined);
      const rec = store.get(c.mac);
      let canWake = false;
      try {
        canWake = rec ? (credentialFromStoredKey(rec.registKey), true) : false;
      } catch {
        canWake = false;
      }
      const state: ConsoleFact['state'] = !found ? 'absent' : found.state === 'ready' ? 'ready' : 'standby';
      return { name: c.nickname || 'PS5', state, canWake };
    }),
  );
}

/** Today's minutes of each person: played, allowed today (with the extra), left. */
export function peopleFacts(accounts: AccountStore): Array<{ name: string; role: string; usedSeconds: number; allowedMinutes: number | null; remainingSeconds: number | null }> {
  return accounts.list().map((u) => {
    const base = accounts.baseMinutesToday(u.name);
    return { name: u.name, role: u.role, usedSeconds: u.usedSecondsToday, allowedMinutes: base === null ? null : base + u.extraMinutesToday, remainingSeconds: accounts.remainingSeconds(u.name) };
  });
}
