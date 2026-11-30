// SPDX-License-Identifier: AGPL-3.0-only
//
// Which of this computer's addresses to offer a browser as WebRTC host candidates, and where the UDP socket listens.
// The browser tries them all at once and keeps the first that answers, so offering one too many costs nothing but a
// failed check; the order only says which to prefer.

import { networkInterfaces } from 'node:os';

const isLoopback = (a: string): boolean => a.startsWith('127.') || a === '::1';
const rank = (a: string): number => {
  if (/^192\.168\./.test(a) || /^10\./.test(a)) return 0; // a home network
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(a)) return /^172\.1[78]\./.test(a) ? 3 : 1; // 172.17/18 are usually Docker's own
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) return 2; // a tailnet (CGNAT range)
  return 4;
};

export interface RtcPlace {
  bindHost: string;
  addresses: string[];
}

/**
 * `local`: the address this connection reached the bridge on (best, when it is not loopback). `remote`: where the page
 * is. `loopbackOnly`: the bridge answers on this computer alone (no proxy, no other address): then the UDP socket does
 * too. Otherwise it listens on every address, as the page may sit behind a proxy on this computer and really be on
 * another one.
 */
export function rtcPlace(o: { local?: string | undefined; remote?: string | undefined; loopbackOnly: boolean }, interfaces = networkInterfaces()): RtcPlace {
  const strip = (a: string | undefined): string => (a ?? '').replace(/^::ffff:/, '');
  const local = strip(o.local);
  const remote = strip(o.remote);
  if (o.loopbackOnly) return { bindHost: '127.0.0.1', addresses: ['127.0.0.1'] };
  const found: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal && !isLoopback(i.address)) found.push(i.address);
  }
  const sorted = [...new Set(found)].sort((a, b) => rank(a) - rank(b));
  const first = local && !isLoopback(local) && local.includes('.') ? [local] : [];
  const addresses = [...new Set([...first, ...sorted])];
  // A page on this same computer (the proxy is here too) is reached on loopback as well.
  if (isLoopback(remote)) addresses.push('127.0.0.1');
  return { bindHost: '0.0.0.0', addresses: addresses.slice(0, 8) };
}
