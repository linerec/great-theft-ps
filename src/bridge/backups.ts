// SPDX-License-Identifier: AGPL-3.0-only
//
// Copies of what cannot be made again without the console and the family: the console registrations (the PSN account id
// and the keys the PS5 gave this server) and the accounts (names, password hashes, minutes per day and what was played).
//
//  - Once a day the server writes an encrypted copy into GTP_HOME/backups and keeps the newest 7. It uses the same file
//    format as `npm run consoles -- export` (src/console/backup.ts: scrypt and AES-256-GCM), with the accounts added, so
//    the console part of a copy is restored with `npm run consoles -- import <file>` and the accounts with
//    `npm run consoles -- import-accounts <file>`.
//  - The passphrase comes from GTP_BACKUP_PASSPHRASE. Without one (or with one too short) there are no automatic copies,
//    and the owner's status view says so: an unencrypted copy of keys and password hashes is not written anywhere.
//  - The owner can also download a copy from the page, encrypted with a passphrase typed there for that copy only.
//  - No copy is made while a stream runs: the key derivation takes the processor for a moment, and that would be a hitch.

import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { encryptBackup, MIN_PASSPHRASE } from '../console/backup.ts';
import type { ConsoleStore } from '../console/store.ts';
import type { AccountStore } from './accounts.ts';

export const KEEP = 7;
const FILE_RE = /^gtp-backup-(\d{4}-\d{2}-\d{2})\.gtpbackup$/;

export interface BackupsOptions {
  /** The folder the daily copies go into (GTP_HOME/backups). */
  dir: string;
  store: ConsoleStore;
  accounts?: AccountStore;
  /** For the daily copies; undefined = none. */
  passphrase?: string | undefined;
  keep?: number;
  /** Is a stream running? Then the copy waits. */
  busy?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

export interface BackupInfo {
  file: string;
  day: string;
  /** When it was written (ms since 1970). */
  at: number;
}

export class Backups {
  readonly dir: string;
  readonly keep: number;
  #o: BackupsOptions;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: BackupsOptions) {
    this.#o = o;
    this.dir = o.dir;
    this.keep = o.keep ?? KEEP;
  }

  /** Why there are no daily copies, or null when there are. */
  get off(): 'no-passphrase' | 'weak-passphrase' | null {
    const p = this.#o.passphrase;
    if (p === undefined || p === '') return 'no-passphrase';
    return [...p].length < MIN_PASSPHRASE ? 'weak-passphrase' : null;
  }

  /** Everything a copy holds: the console store as it is exported, and the accounts next to it. */
  payload(): Record<string, unknown> {
    return { ...this.#o.store.snapshot(), ...(this.#o.accounts ? { accounts: this.#o.accounts.backupData() } : {}) };
  }

  /** An encrypted copy for this passphrase (the owner's download, or the daily one). */
  make(passphrase: string): string {
    return encryptBackup(this.payload(), passphrase);
  }

  #day(): string {
    const now = (this.#o.now ?? Date.now)();
    return this.#o.accounts ? this.#o.accounts.dayOf(now) : new Date(now).toISOString().slice(0, 10);
  }

  /** The copies on disk, newest first. */
  list(): BackupInfo[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .map((file) => ({ file, m: FILE_RE.exec(file) }))
      .filter((x): x is { file: string; m: RegExpExecArray } => x.m !== null)
      .map(({ file, m }) => ({ file, day: m[1]!, at: statSync(path.join(this.dir, file)).mtimeMs }))
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  }

  /**
   * Writes today's copy if there is none yet (and a passphrase, and nobody playing), then keeps only the newest `keep`.
   * Returns the file written, or null.
   */
  runIfDue(): string | null {
    if (this.off || this.#o.busy?.()) return null;
    const day = this.#day();
    const file = path.join(this.dir, `gtp-backup-${day}.gtpbackup`);
    if (existsSync(file)) return null;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, this.make(this.#o.passphrase!), { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* not every file system has modes */
    }
    for (const old of this.list().slice(this.keep)) rmSync(path.join(this.dir, old.file), { force: true });
    this.#o.log?.(`backup written: ${path.basename(file)} (keeping the newest ${this.keep})`);
    return file;
  }

  /** Looks once an hour (and a minute after starting) whether today's copy is due. */
  start(): void {
    if (this.#timer || this.off) return;
    const tick = (): void => {
      try {
        this.runIfDue();
      } catch (e) {
        this.#o.log?.(`backup failed: ${(e as Error).message}`);
      }
    };
    setTimeout(tick, 60_000).unref();
    this.#timer = setInterval(tick, 3600_000);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
