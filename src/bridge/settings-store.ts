// SPDX-License-Identifier: AGPL-3.0-only
//
// What a person set up in the page and wants to find again on another day or another computer: the profile in use (the keys,
// the mouse feel) and the key layout they made by hand. One small file of JSON next to the other state of the bridge, readable
// by this user only, one entry per person (the account name, or "local" when nobody logs in).
//
// The caller checks what it stores (api.ts runs a profile through validateProfile), so what is read back is as good as what
// was written; a file that is damaged or edited into nonsense is treated as empty rather than stopping the bridge.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Layer, Profile } from '../engine/profile.ts';

export interface PlayerSettings {
  /** The profile in use. */
  profile: Profile;
  /** The key layout the person made by hand, kept while one of the ready-made ones is in use; null when there is none. */
  customLayers: Layer[] | null;
}

export interface StoredSettings extends PlayerSettings {
  savedAt: string;
}

/** More names than any household has accounts: a file that grows without end is a way to fill the disk of a server on the internet. */
export const MAX_PEOPLE = 200;

export class SettingsStore {
  readonly file: string;
  #items = new Map<string, StoredSettings>();
  #now: () => number;

  constructor(dir: string, now: () => number = Date.now) {
    this.file = path.join(dir, 'player-settings.json');
    this.#now = now;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, StoredSettings>;
      for (const [user, value] of Object.entries(raw)) {
        if (value && typeof value === 'object' && typeof value.savedAt === 'string' && value.profile && typeof value.profile === 'object') this.#items.set(user, value);
      }
    } catch {
      // a damaged file: start empty, and the next save writes a good one
    }
  }

  get(user: string): StoredSettings | null {
    return this.#items.get(user) ?? null;
  }

  /** Keeps a person's settings in place of what was there. False when there is no room for another person. */
  put(user: string, settings: PlayerSettings): StoredSettings | null {
    if (!this.#items.has(user) && this.#items.size >= MAX_PEOPLE) return null;
    const stored: StoredSettings = { profile: settings.profile, customLayers: settings.customLayers, savedAt: new Date(this.#now()).toISOString() };
    this.#items.set(user, stored);
    // Written whole and moved into place, so that a stop in the middle leaves the old file or the new one, not half of either.
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.#items)), { mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* a file system without modes */
    }
    return stored;
  }
}
