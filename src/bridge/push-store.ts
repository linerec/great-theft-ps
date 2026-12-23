// SPDX-License-Identifier: AGPL-3.0-only
//
// Who gets notifications, and the server's push key (src/bridge/web-push.ts). This project's own.
//
// Kept in push.json next to the accounts, readable only by this user: the key pair (made the first time), and per
// person the devices that turned notifications on (the push service's address, the device's keys, the language of the
// page, the server's own address to say who sends). A person who is no longer there gets nothing.

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { langOf, type Lang } from '../i18n/index.ts';
import { makeVapidKeys, parseSubscription, sendPush, type Fetcher, type PushSubscriptionJson, type VapidKeys } from './web-push.ts';

export interface PushMessage {
  title: string;
  body: string;
  /** Opened when the notification is tapped (same site). */
  url: string;
  /** A newer notification with the same tag replaces the older one. */
  tag?: string;
}

interface Device {
  name: string;
  sub: PushSubscriptionJson;
  lang: string;
  subject: string;
  at: number;
}

interface PushFile {
  keys?: VapidKeys;
  devices?: Device[];
}

/** At most this many devices per person (an old one is dropped for a new one). */
const DEVICES_PER_PERSON = 5;

export class PushStore {
  #file: string;
  #keys: VapidKeys;
  #devices: Device[];
  #fetcher: Fetcher | undefined;

  constructor(dir: string, o: { fetcher?: Fetcher } = {}) {
    this.#file = path.join(dir, 'push.json');
    this.#fetcher = o.fetcher;
    let data: PushFile = {};
    try {
      if (existsSync(this.#file)) data = JSON.parse(readFileSync(this.#file, 'utf8')) as PushFile;
    } catch {
      data = {};
    }
    this.#devices = Array.isArray(data.devices) ? data.devices.filter((d) => d && typeof d.name === 'string' && parseSubscription(d.sub)) : [];
    if (data.keys?.privateJwk?.d && data.keys.publicKey) this.#keys = data.keys;
    else {
      this.#keys = makeVapidKeys();
      this.#save();
    }
  }

  get publicKey(): string {
    return this.#keys.publicKey;
  }

  /** A person's device turned notifications on. False when it is not a subscription this server sends to. */
  add(name: string, subscription: unknown, lang: string, subject: string): boolean {
    const sub = parseSubscription(subscription);
    if (!sub) return false;
    this.#devices = this.#devices.filter((d) => d.sub.endpoint !== sub.endpoint);
    this.#devices.push({ name, sub, lang: lang.slice(0, 8), subject: subject.slice(0, 200), at: Date.now() });
    const mine = this.#devices.filter((d) => d.name === name);
    if (mine.length > DEVICES_PER_PERSON) this.#devices = this.#devices.filter((d) => d !== mine[0]);
    this.#save();
    return true;
  }

  /** Turned off on a device (only that person's own). */
  remove(name: string, endpoint: string): void {
    const before = this.#devices.length;
    this.#devices = this.#devices.filter((d) => !(d.name === name && d.sub.endpoint === endpoint));
    if (this.#devices.length !== before) this.#save();
  }

  count(name: string): number {
    return this.#devices.filter((d) => d.name === name).length;
  }

  /** Send to every device of these people, each in its page's language. Gone devices are dropped. Returns how many got it. */
  async notify(names: readonly string[], message: (lang: Lang) => PushMessage): Promise<number> {
    const targets = this.#devices.filter((d) => names.includes(d.name));
    const results = await Promise.all(targets.map(async (d) => ({ d, r: await sendPush(this.#keys, d.sub, message(langOf(d.lang)), d.subject, this.#fetcher) })));
    const gone = new Set(results.filter((x) => x.r === 'gone').map((x) => x.d));
    if (gone.size) {
      this.#devices = this.#devices.filter((d) => !gone.has(d));
      this.#save();
    }
    return results.filter((x) => x.r === 'sent').length;
  }

  #save(): void {
    const tmp = `${this.#file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ keys: this.#keys, devices: this.#devices }), { mode: 0o600 });
    renameSync(tmp, this.#file);
    try {
      chmodSync(this.#file, 0o600);
    } catch {
      /* not every file system has modes */
    }
  }
}
