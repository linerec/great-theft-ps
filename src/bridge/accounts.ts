// SPDX-License-Identifier: AGPL-3.0-only
//
// People who may use a bridge that is reachable from the internet: logins, the time each may play per day, and the
// sessions they get when they log in. This project's own.
//
//  - Two roles. The owner has no limit and manages the others; a member has a number of minutes per day (or none: no limit).
//  - Nobody's password is ever typed to whoever sets this up: the owner (and later each member) is invited with a
//    one-time code, and sets the password in the page. Passwords are kept only as scrypt hashes.
//  - A login gives a random session value that is kept only as a hash on this side. It lives for 30 days from the last
//    use and ends when the person logs out, is disabled or gets a new password.
//  - Play time is counted per person per calendar day in one time zone (so "per day" means the family's day, not UTC's),
//    from when the stream starts until it ends, and kept in a file so a restart does not give the day back.
//  - The owner's finer controls for a family: other minutes on Saturdays and Sundays, hours of the day in which a member
//    may start playing, extra minutes for today only (gone at midnight), and a member's request for more time that the
//    owner grants or dismisses. A member can ask; only the owner can give.
//  - Bedtime: per member, the end of their hours may also end a game that is running (off unless the owner turns it on).
//  - Where an account is used, for the owner only: each login keeps when it was made and the browser and address it came
//    from, and when and from where it was last used; each game played keeps its start, length, browser and address (40
//    days, plays.json). Asked for by a parent whose child said friends used the child's login. The owner can log a
//    person out on one browser or everywhere. The addresses stay on this server and are shown to nobody else.
//
// Everything is kept in one directory (`GTP_HOME`, next to the console registrations) as three small files that only
// this user can read. No external library: node:crypto does the hashing.

import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deviceName } from './device-name.ts';

export type Role = 'owner' | 'member';

/** Hours of the day in which a member may start playing, "HH:MM" in the store's time zone. `to` before `from` goes past midnight. */
export interface PlayHours {
  from: string;
  to: string;
}

export interface UserRecord {
  name: string;
  role: Role;
  /** Minutes per day; null = no limit. */
  dailyMinutes: number | null;
  /** Minutes on Saturdays and Sundays; null = the same as every other day. (Absent in files written before it existed.) */
  weekendMinutes: number | null;
  /** When a member may start playing; null = at any time. (Absent in older files.) */
  hours: PlayHours | null;
  /** End a running game when the hours end (bedtime), not only refuse to start one. (Absent in older files: off.) */
  bedtime: boolean;
  /** "scrypt$N$r$p$salt$hash" (base64), or null until the invited person has set a password. */
  password: string | null;
  disabled: boolean;
  createdAt: string;
}

export interface PublicUser {
  name: string;
  role: Role;
  dailyMinutes: number | null;
  disabled: boolean;
  /** Has set a password (false while an invitation is still open). */
  active: boolean;
  usedSecondsToday: number;
  weekendMinutes: number | null;
  hours: PlayHours | null;
  /** A running game ends when the hours end. */
  bedtime: boolean;
  /** Minutes the owner added for today only. */
  extraMinutesToday: number;
  /** An open request for more time, if the person asked. */
  request: TimeRequest | null;
}

export interface TimeRequest {
  /** When it was asked (ms since 1970). */
  at: number;
  /** How many minutes were asked for. */
  minutes: number;
}

/** Extra minutes for one day and the open requests (family.json). */
interface FamilyFile {
  extra: { [day: string]: { [name: string]: number } };
  requests: { [name: string]: TimeRequest };
}

interface Invite {
  /** sha256 of the code, hex. */
  hash: string;
  name: string;
  expiresAt: number;
}

interface SessionRecord {
  /** sha256 of the session value, hex. */
  hash: string;
  name: string;
  expiresAt: number;
  /** When and from where it was made, and when and from where it was last used (sessions made before 2026-12-22 have none). */
  createdAt?: number;
  device?: string;
  ip?: string;
  lastSeenAt?: number;
  lastIp?: string;
  lastDevice?: string;
}

/** Where a request came from, for the owner's view of an account's logins and plays. */
export interface ClientInfo {
  ip?: string | undefined;
  userAgent?: string | undefined;
}

/** One logged-in browser of a person, as the owner sees it. id: the start of the session's hash (it cannot log in). */
export interface SessionView {
  id: string;
  createdAt: number | null;
  device: string | null;
  ip: string | null;
  lastSeenAt: number | null;
  lastIp: string | null;
  lastDevice: string | null;
}

/** One game played: who, when, how long, from which browser and address. */
export interface PlayRecord {
  name: string;
  start: number;
  end: number;
  seconds: number;
  device: string;
  ip: string;
}
/** Plays are kept this many days, and at most this many. */
const PLAYS_DAYS = 40;
const PLAYS_MAX = 1000;
/** A session's "last used" is written at most this often (or when the address or browser changes). */
const SEEN_EVERY_MS = 10 * 60_000;

interface UsageFile {
  [day: string]: { [name: string]: number };
}

export interface ScryptCost {
  n: number;
  r: number;
  p: number;
}

export interface AccountOptions {
  dir: string;
  /** How costly a password hash is to make. The default is what a real server uses; tests pass a cheap one. */
  scryptCost?: ScryptCost;
  /** IANA time zone that decides where a day ends. Default America/New_York. */
  timeZone?: string;
  now?: () => number;
}

export const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 3600 * 1000;
const INVITE_MS = 48 * 3600 * 1000;
export const MIN_PASSWORD = 8;
const NAME_RE = /^[\p{L}\p{N}_-]{1,24}$/u;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** The most extra minutes the owner may add to one day. */
export const MAX_EXTRA = 240;
/** A member asks again at most this often: a button pressed over and over is one request. */
const ASK_GAP_MS = 2 * 60_000;
const bare = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** An address as kept: without the IPv4-in-IPv6 prefix, at most 64 characters, 'unknown' when there is none. */
const cleanIp = (ip: string | undefined): string => String(ip ?? '').replace(/^::ffff:/i, '').slice(0, 64) || 'unknown';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const sameHex = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32, { N: n, r, p, maxmem: 128 * n * r * 2 }, (e, key) => (e ? reject(e) : resolve(key))));
}

export async function hashPassword(password: string, params = { n: 16384, r: 8, p: 1 }): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, params.n, params.r, params.p);
  return `scrypt$${params.n}$${params.r}$${params.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p)).catch(() => null);
  return key !== null && key.length === expected.length && timingSafeEqual(key, expected);
}

/** What kind of change a person asked for failed, in a word the page can show. */
export class AccountError extends Error {
  code: 'bad-name' | 'bad-password' | 'exists' | 'unknown' | 'bad-invite' | 'bad-minutes' | 'last-owner' | 'bad-hours' | 'no-limit' | 'too-soon';
  constructor(code: AccountError['code'], message: string) {
    super(message);
    this.name = 'AccountError';
    this.code = code;
  }
}

export interface LoginOk {
  session: string;
  user: PublicUser;
}

export class AccountStore {
  readonly dir: string;
  readonly timeZone: string;
  #now: () => number;
  #cost: ScryptCost;
  #users: UserRecord[] = [];
  #invites: Invite[] = [];
  #sessions: SessionRecord[] = [];
  #plays: PlayRecord[] = [];
  #usage: UsageFile = {};
  #family: FamilyFile = { extra: bare(), requests: bare() };
  #dayFormat: Intl.DateTimeFormat;
  #clockFormat: Intl.DateTimeFormat;
  #secondsFormat: Intl.DateTimeFormat;
  #weekdayFormat: Intl.DateTimeFormat;
  /** A password hash that nobody has the password for, checked when the name is unknown so that both cases take the same time. */
  #dummy: Promise<string>;

  constructor(opts: AccountOptions) {
    this.dir = opts.dir;
    this.timeZone = opts.timeZone ?? 'America/New_York';
    this.#now = opts.now ?? Date.now;
    this.#cost = opts.scryptCost ?? { n: 16384, r: 8, p: 1 };
    this.#dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    this.#clockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: this.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    this.#secondsFormat = new Intl.DateTimeFormat('en-GB', { timeZone: this.timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    this.#weekdayFormat = new Intl.DateTimeFormat('en-US', { timeZone: this.timeZone, weekday: 'short' });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.#users = this.#migrate(this.#load<UserRecord[]>('accounts.json', []));
    this.#invites = this.#load<Invite[]>('invites.json', []);
    this.#sessions = this.#load<SessionRecord[]>('sessions.json', []);
    this.#plays = this.#load<PlayRecord[]>('plays.json', []);
    this.#usage = this.#load<UsageFile>('usage.json', {});
    const family = this.#load<Partial<FamilyFile>>('family.json', {});
    // Keyed by people's names, which may be any word ("__proto__" included): kept in objects without a prototype.
    const extra = bare<FamilyFile['extra'][string]>();
    for (const [day, per] of Object.entries(family.extra ?? {})) if (per && typeof per === 'object') extra[day] = Object.assign(bare<number>(), per);
    this.#family = { extra, requests: Object.assign(bare<TimeRequest>(), family.requests && typeof family.requests === 'object' ? family.requests : {}) };
    this.#dummy = hashPassword(randomBytes(16).toString('hex'), this.#cost);
  }

  #load<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, file), 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  /**
   * People written before weekend minutes, play hours and bedtime existed get them as "the same every day", "at any time"
   * and "a running game is not ended", so nothing changes for them; the file is written again once in the new shape.
   */
  #migrate(users: UserRecord[]): UserRecord[] {
    let changed = false;
    for (const u of users) {
      if (u.weekendMinutes === undefined) {
        u.weekendMinutes = null;
        changed = true;
      }
      if (u.hours === undefined) {
        u.hours = null;
        changed = true;
      }
      if (typeof u.bedtime !== 'boolean') {
        u.bedtime = false;
        changed = true;
      }
    }
    if (changed) this.#save('accounts.json', users);
    return users;
  }

  #save(file: string, data: unknown): void {
    const target = path.join(this.dir, file);
    const temp = `${target}.tmp`;
    writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(temp, target);
    try {
      chmodSync(target, 0o600);
    } catch {
      /* not every file system has modes */
    }
  }

  /** The calendar day (YYYY-MM-DD) in this store's time zone. */
  dayOf(ms = this.#now()): string {
    return this.#dayFormat.format(new Date(ms));
  }

  /** True before anyone has been set up: the first thing to do is to invite the owner. */
  get empty(): boolean {
    return this.#users.length === 0;
  }

  #user(name: string): UserRecord | undefined {
    const lower = name.toLowerCase();
    return this.#users.find((u) => u.name.toLowerCase() === lower);
  }

  #public(u: UserRecord): PublicUser {
    return {
      name: u.name, role: u.role, dailyMinutes: u.dailyMinutes, disabled: u.disabled, active: u.password !== null, usedSecondsToday: this.usedSeconds(u.name),
      weekendMinutes: u.weekendMinutes, hours: u.hours, bedtime: u.bedtime, extraMinutesToday: this.extraMinutes(u.name), request: this.#family.requests[u.name] ?? null,
    };
  }

  list(): PublicUser[] {
    return this.#users.map((u) => this.#public(u));
  }

  get(name: string): PublicUser | null {
    const u = this.#user(name);
    return u ? this.#public(u) : null;
  }

  // ---------------------------------------------------------------- inviting and passwords

  #checkMinutes(minutes: number | null): void {
    if (minutes !== null && (!Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60)) throw new AccountError('bad-minutes', 'minutes per day must be a whole number from 0 to 1440, or none');
  }

  /**
   * Make room for a person and return the one-time code that lets them set their password. The same call for the
   * owner and for members, and again for someone who lost their password (it ends their sessions).
   */
  invite(name: string, o: { role?: Role; dailyMinutes?: number | null } = {}): { code: string; expiresAt: number } {
    if (!NAME_RE.test(name)) throw new AccountError('bad-name', 'a name is 1 to 24 letters, digits, - or _');
    const existing = this.#user(name);
    const role = o.role ?? existing?.role ?? 'member';
    const minutes = o.dailyMinutes !== undefined ? o.dailyMinutes : role === 'owner' ? null : (existing?.dailyMinutes ?? 120);
    this.#checkMinutes(minutes);
    if (existing) {
      existing.password = null;
      if (o.role) existing.role = o.role;
      if (o.dailyMinutes !== undefined) existing.dailyMinutes = o.dailyMinutes;
      this.#sessions = this.#sessions.filter((s) => s.name !== existing.name);
      this.#save('sessions.json', this.#sessions);
    } else {
      this.#users.push({ name, role, dailyMinutes: role === 'owner' ? null : minutes, weekendMinutes: null, hours: null, bedtime: false, password: null, disabled: false, createdAt: new Date(this.#now()).toISOString() });
    }
    this.#save('accounts.json', this.#users);
    const code = randomBytes(18).toString('base64url');
    const name2 = (this.#user(name) as UserRecord).name;
    this.#invites = this.#invites.filter((i) => i.name !== name2 && i.expiresAt > this.#now());
    const expiresAt = this.#now() + INVITE_MS;
    this.#invites.push({ hash: sha(code), name: name2, expiresAt });
    this.#save('invites.json', this.#invites);
    return { code, expiresAt };
  }

  /** Which name a code is for, if it is still good. For showing "set a password for <name>". */
  inviteFor(code: string): string | null {
    const h = sha(code);
    const found = this.#invites.find((i) => sameHex(i.hash, h) && i.expiresAt > this.#now());
    return found ? found.name : null;
  }

  async acceptInvite(code: string, password: string, client: ClientInfo = {}): Promise<LoginOk> {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 200) throw new AccountError('bad-password', `a password is at least ${MIN_PASSWORD} characters`);
    const name = this.inviteFor(code);
    const user = name ? this.#user(name) : undefined;
    if (!name || !user) throw new AccountError('bad-invite', 'this invitation is not valid any more');
    user.password = await hashPassword(password, this.#cost);
    this.#invites = this.#invites.filter((i) => !sameHex(i.hash, sha(code)));
    this.#save('accounts.json', this.#users);
    this.#save('invites.json', this.#invites);
    return { session: this.#newSession(user.name, client), user: this.#public(user) };
  }

  // ---------------------------------------------------------------- logging in

  /** The person, when name and password are right. Null otherwise; a wrong name and a wrong password look the same. */
  async login(name: string, password: string, client: ClientInfo = {}): Promise<LoginOk | null> {
    const user = typeof name === 'string' ? this.#user(name) : undefined;
    const stored = user?.password ?? (await this.#dummy);
    const ok = typeof password === 'string' && password.length <= 200 && (await verifyPassword(password, stored));
    if (!user || !user.password || user.disabled || !ok) return null;
    return { session: this.#newSession(user.name, client), user: this.#public(user) };
  }

  #newSession(name: string, client: ClientInfo): string {
    const value = randomBytes(32).toString('base64url');
    const now = this.#now();
    this.#sessions = this.#sessions.filter((s) => s.expiresAt > now);
    const ip = cleanIp(client.ip);
    const device = deviceName(client.userAgent);
    this.#sessions.push({ hash: sha(value), name, expiresAt: now + SESSION_MS, createdAt: now, device, ip, lastSeenAt: now, lastIp: ip, lastDevice: device });
    this.#save('sessions.json', this.#sessions);
    return value;
  }

  /** Who a session value belongs to (and renews it, and notes where it is used from). Null when unknown, ended, or disabled. */
  userFor(session: string | undefined, client?: ClientInfo): PublicUser | null {
    if (!session) return null;
    const h = sha(session);
    const now = this.#now();
    const found = this.#sessions.find((s) => sameHex(s.hash, h) && s.expiresAt > now);
    if (!found) return null;
    const user = this.#user(found.name);
    if (!user || user.disabled || user.password === null) return null;
    let changed = false;
    // Renew at most once an hour, so that using it does not rewrite a file every time.
    if (found.expiresAt - now < SESSION_MS - 3600_000) {
      found.expiresAt = now + SESSION_MS;
      changed = true;
    }
    if (client) {
      const ip = cleanIp(client.ip);
      const device = deviceName(client.userAgent);
      if (found.lastIp !== ip || found.lastDevice !== device || now - (found.lastSeenAt ?? 0) >= SEEN_EVERY_MS) {
        found.lastSeenAt = now;
        found.lastIp = ip;
        found.lastDevice = device;
        changed = true;
      }
    }
    if (changed) this.#save('sessions.json', this.#sessions);
    return this.#public(user);
  }

  logout(session: string | undefined): void {
    if (!session) return;
    const h = sha(session);
    const before = this.#sessions.length;
    this.#sessions = this.#sessions.filter((s) => !sameHex(s.hash, h));
    if (this.#sessions.length !== before) this.#save('sessions.json', this.#sessions);
  }

  // ---------------------------------------------------------------- where an account is used (the owner's view)

  /** The browsers a person is logged in on now, newest use first. */
  sessionsOf(name: string): SessionView[] {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    const now = this.#now();
    return this.#sessions
      .filter((s) => s.name === u.name && s.expiresAt > now)
      .map((s) => ({ id: s.hash.slice(0, 16), createdAt: s.createdAt ?? null, device: s.device ?? null, ip: s.ip ?? null, lastSeenAt: s.lastSeenAt ?? null, lastIp: s.lastIp ?? null, lastDevice: s.lastDevice ?? null }))
      .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  }

  /** Log a person out on one browser (id from sessionsOf), or everywhere (no id). Returns how many were ended. */
  endSessions(name: string, id?: string): number {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    const before = this.#sessions.length;
    this.#sessions = this.#sessions.filter((s) => !(s.name === u.name && (id === undefined || s.hash.slice(0, 16) === id)));
    const ended = before - this.#sessions.length;
    if (ended > 0) this.#save('sessions.json', this.#sessions);
    return ended;
  }

  /** Keep one game played (the bridge calls this when a stream ends). Very short ones (under 10 s) are not kept. */
  recordPlay(name: string, start: number, seconds: number, client: ClientInfo): void {
    const u = this.#user(name);
    if (!u || !(seconds >= 10)) return;
    const now = this.#now();
    const cutoff = now - PLAYS_DAYS * 24 * 3600 * 1000;
    this.#plays = this.#plays.filter((p) => p.end > cutoff);
    this.#plays.push({ name: u.name, start, end: now, seconds: Math.round(seconds), device: deviceName(client.userAgent), ip: cleanIp(client.ip) });
    if (this.#plays.length > PLAYS_MAX) this.#plays = this.#plays.slice(-PLAYS_MAX);
    this.#save('plays.json', this.#plays);
  }

  /** A person's games of the last 40 days, newest first. */
  playsOf(name: string): PlayRecord[] {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    return this.#plays.filter((p) => p.name === u.name).sort((a, b) => b.start - a.start);
  }

  // ---------------------------------------------------------------- the owner's controls

  setMinutes(name: string, minutes: number | null): PublicUser {
    this.#checkMinutes(minutes);
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    u.dailyMinutes = u.role === 'owner' ? null : minutes;
    this.#save('accounts.json', this.#users);
    return this.#public(u);
  }

  setDisabled(name: string, disabled: boolean): PublicUser {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    if (disabled && u.role === 'owner' && this.#users.filter((x) => x.role === 'owner' && !x.disabled).length <= 1) throw new AccountError('last-owner', 'the only owner cannot be switched off');
    u.disabled = disabled;
    if (disabled) {
      this.#sessions = this.#sessions.filter((s) => s.name !== u.name);
      this.#save('sessions.json', this.#sessions);
    }
    this.#save('accounts.json', this.#users);
    return this.#public(u);
  }

  remove(name: string): void {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    if (u.role === 'owner' && this.#users.filter((x) => x.role === 'owner').length <= 1) throw new AccountError('last-owner', 'the only owner cannot be removed');
    this.#users = this.#users.filter((x) => x !== u);
    this.#sessions = this.#sessions.filter((s) => s.name !== u.name);
    this.#invites = this.#invites.filter((i) => i.name !== u.name);
    this.#plays = this.#plays.filter((p) => p.name !== u.name);
    this.#save('plays.json', this.#plays);
    delete this.#family.requests[u.name];
    this.#save('accounts.json', this.#users);
    this.#save('sessions.json', this.#sessions);
    this.#save('invites.json', this.#invites);
    this.#save('family.json', this.#family);
  }

  // ---------------------------------------------------------------- play time

  usedSeconds(name: string, day = this.dayOf()): number {
    const key = this.#user(name)?.name ?? name;
    return Math.round(this.#usage[day]?.[key] ?? 0);
  }

  /** Is this moment a Saturday or a Sunday where the family lives? */
  isWeekend(ms = this.#now()): boolean {
    const day = this.#weekdayFormat.format(new Date(ms));
    return day === 'Sat' || day === 'Sun';
  }

  /** The minutes a person may play today before any extra: the weekend's when it is the weekend and they have their own, else the daily ones. */
  baseMinutesToday(name: string): number | null {
    const u = this.#user(name);
    if (!u || u.role === 'owner' || u.dailyMinutes === null) return null;
    return this.isWeekend() && u.weekendMinutes !== null ? u.weekendMinutes : u.dailyMinutes;
  }

  /** Seconds left today: null = no limit. Never below 0. The extra minutes the owner gave today count; tomorrow they are gone. */
  remainingSeconds(name: string): number | null {
    const u = this.#user(name);
    const base = u ? this.baseMinutesToday(u.name) : null;
    if (!u || base === null) return null;
    return Math.max(0, (base + this.extraMinutes(u.name)) * 60 - this.usedSeconds(u.name));
  }

  // ---------------------------------------------------------------- the owner's finer controls

  /** Extra minutes the owner gave this person for today (0 on any other day). */
  extraMinutes(name: string, day = this.dayOf()): number {
    const key = this.#user(name)?.name ?? name;
    return this.#family.extra[day]?.[key] ?? 0;
  }

  /** Give a member more minutes for today only (the owner's "+15 min"). Answers an open request of theirs. */
  grantExtra(name: string, minutes: number): PublicUser {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    if (u.role === 'owner' || u.dailyMinutes === null) throw new AccountError('no-limit', 'this person has no limit');
    const day = this.dayOf();
    const total = this.extraMinutes(u.name, day) + minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || total > MAX_EXTRA) throw new AccountError('bad-minutes', `extra minutes are a whole number, at most ${MAX_EXTRA} in a day`);
    // Only today's extras matter; older days are dropped so the file stays small.
    for (const d of Object.keys(this.#family.extra)) if (d !== day) delete this.#family.extra[d];
    (this.#family.extra[day] ??= bare<number>())[u.name] = total;
    delete this.#family.requests[u.name];
    this.#save('family.json', this.#family);
    return this.#public(u);
  }

  /** Minutes on Saturdays and Sundays; null = the same as the other days. */
  setWeekendMinutes(name: string, minutes: number | null): PublicUser {
    this.#checkMinutes(minutes);
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    u.weekendMinutes = u.role === 'owner' ? null : minutes;
    this.#save('accounts.json', this.#users);
    return this.#public(u);
  }

  /**
   * The hours in which a member may start playing; null = any time. `bedtime`, when given, says whether the end of the
   * hours also ends a game that is running (left as it was when not given).
   */
  setHours(name: string, hours: PlayHours | null, bedtime?: boolean): PublicUser {
    if (hours !== null && (!HHMM_RE.test(String(hours.from)) || !HHMM_RE.test(String(hours.to)) || hours.from === hours.to)) throw new AccountError('bad-hours', 'hours are two different times of day, HH:MM');
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    u.hours = u.role === 'owner' || hours === null ? null : { from: hours.from, to: hours.to };
    if (bedtime !== undefined) u.bedtime = u.role !== 'owner' && bedtime === true;
    this.#save('accounts.json', this.#users);
    return this.#public(u);
  }

  /** "19:10": the time of day where the family lives. */
  clock(ms = this.#now()): string {
    return this.#clockFormat.format(new Date(ms));
  }

  /** May this person start playing now? The owner always may; a member outside their hours may not, and is told the hours. */
  allowedNow(name: string): { ok: true } | { ok: false; from: string; to: string } {
    const u = this.#user(name);
    if (!u || u.role === 'owner' || !u.hours) return { ok: true };
    const now = minutesOf(this.clock());
    const from = minutesOf(u.hours.from);
    const to = minutesOf(u.hours.to);
    const inside = from < to ? now >= from && now < to : now >= from || now < to;
    return inside ? { ok: true } : { ok: false, from: u.hours.from, to: u.hours.to };
  }

  /**
   * Seconds until a member's bedtime: the end of their hours, when the owner chose that it ends a running game. Null when
   * nothing ends a game at a time of day (no hours, bedtime off, the owner). 0 outside the hours: a game that is still
   * running then (the hours were changed during it) ends at once.
   */
  untilBedtime(name: string): number | null {
    const u = this.#user(name);
    if (!u || u.role === 'owner' || !u.hours || !u.bedtime) return null;
    const parts = this.#secondsFormat.formatToParts(new Date(this.#now()));
    const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const now = part('hour') * 3600 + part('minute') * 60 + part('second');
    const from = minutesOf(u.hours.from) * 60;
    const to = minutesOf(u.hours.to) * 60;
    const inside = from < to ? now >= from && now < to : now >= from || now < to;
    return inside ? (to - now + 86_400) % 86_400 : 0;
  }

  /** What a member has left now: the smaller of the day's minutes and the time until bedtime. Null = nothing ends it. */
  secondsLeft(name: string): number | null {
    const minutes = this.remainingSeconds(name);
    const bed = this.untilBedtime(name);
    return minutes === null ? bed : bed === null ? minutes : Math.min(minutes, bed);
  }

  /**
   * A member asks the owner for more time. It gives nothing by itself: it is a note in the owner's list until the owner grants
   * or dismisses it. One open request per person; asking again soon after is refused as the same request.
   */
  askForTime(name: string, minutes: number): TimeRequest {
    const u = this.#user(name);
    if (!u) throw new AccountError('unknown', 'no such person');
    if (u.role === 'owner' || u.dailyMinutes === null) throw new AccountError('no-limit', 'this person has no limit');
    if (minutes !== 15 && minutes !== 30) throw new AccountError('bad-minutes', 'ask for 15 or 30 minutes');
    const open = this.#family.requests[u.name];
    if (open && this.#now() - open.at < ASK_GAP_MS) throw new AccountError('too-soon', 'already asked');
    const request = { at: this.#now(), minutes };
    this.#family.requests[u.name] = request;
    this.#save('family.json', this.#family);
    return request;
  }

  /** The owner says no (or has seen it): the request leaves the list. */
  dismissRequest(name: string): void {
    const key = this.#user(name)?.name ?? name;
    if (!this.#family.requests[key]) return;
    delete this.#family.requests[key];
    this.#save('family.json', this.#family);
  }

  /** Open requests, oldest first. */
  requests(): Array<TimeRequest & { name: string }> {
    return Object.entries(this.#family.requests).map(([name, r]) => ({ name, ...r })).sort((a, b) => a.at - b.at);
  }

  /**
   * Seconds played on each of the last `days` calendar days where the family lives, oldest first and today last: the
   * owner's week view. Read from the same per-day record that counts the minutes (usage.json, 40 days kept); a day with
   * nothing in it (before the record existed, or no play) is 0. Days are counted on the calendar, not in 24-hour steps,
   * so a day of 23 or 25 hours (summer time) is neither skipped nor counted twice.
   */
  lastDays(name: string, days = 7): Array<{ day: string; seconds: number }> {
    return this.recentDays(days).map((day) => ({ day, seconds: this.usedSeconds(name, day) }));
  }

  /** The last `days` calendar days (YYYY-MM-DD), oldest first and today last. */
  recentDays(days = 7): string[] {
    const [y, m, d] = this.dayOf().split('-').map(Number) as [number, number, number];
    return Array.from({ length: days }, (_, i) => new Date(Date.UTC(y, m - 1, d - (days - 1 - i))).toISOString().slice(0, 10));
  }

  /** Add played seconds to today. Old days (more than 40 back) are dropped so the file stays small. */
  addUsage(name: string, seconds: number): void {
    if (!(seconds > 0)) return;
    const u = this.#user(name);
    if (!u) return;
    const day = this.dayOf();
    const today = (this.#usage[day] ??= {});
    today[u.name] = (today[u.name] ?? 0) + seconds;
    const cutoff = this.dayOf(this.#now() - 40 * 24 * 3600 * 1000);
    for (const d of Object.keys(this.#usage)) if (d < cutoff) delete this.#usage[d];
    this.#save('usage.json', this.#usage);
  }

  /**
   * What an encrypted backup keeps of the accounts (backups.ts): the people with their password hashes and limits, what
   * was played, the extra minutes and requests. Not the sessions or open invitations: after a restore people log in again.
   */
  backupData(): { users: UserRecord[]; usage: UsageFile; family: FamilyFile } {
    return JSON.parse(JSON.stringify({ users: this.#users, usage: this.#usage, family: this.#family }));
  }

  /**
   * Puts the accounts of a backup into a directory (`npm run consoles -- import-accounts`). Refuses to replace accounts that
   * are there unless `force`; checks the shape, so a damaged copy cannot leave half a store. Returns how many people.
   */
  static restore(dir: string, data: unknown, o: { force?: boolean } = {}): number {
    const d = data as { users?: unknown; usage?: unknown; family?: unknown } | null;
    const users = Array.isArray(d?.users) ? (d!.users as UserRecord[]) : null;
    const ok = users !== null && users.length > 0 && users.every((u) => u && typeof u.name === 'string' && NAME_RE.test(u.name) && (u.role === 'owner' || u.role === 'member') && (u.password === null || (typeof u.password === 'string' && u.password.startsWith('scrypt$'))));
    if (!ok || !users.some((u) => u.role === 'owner')) throw new AccountError('unknown', 'this backup holds no accounts');
    if (AccountStore.exists(dir) && !o.force) throw new AccountError('exists', 'accounts are already set up here');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const write = (file: string, value: unknown): void => {
      const target = path.join(dir, file);
      writeFileSync(`${target}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
      renameSync(`${target}.tmp`, target);
    };
    write('accounts.json', users);
    write('usage.json', d!.usage && typeof d!.usage === 'object' ? d!.usage : {});
    write('family.json', d!.family && typeof d!.family === 'object' ? d!.family : { extra: {}, requests: {} });
    write('sessions.json', []);
    write('invites.json', []);
    return users.length;
  }

  /** For the command line: has anything been set up in this directory? */
  static exists(dir: string): boolean {
    return existsSync(path.join(dir, 'accounts.json'));
  }
}
