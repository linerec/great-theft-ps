// SPDX-License-Identifier: AGPL-3.0-only
//
// The install check on the owner's status view: what the server found in the owner's own request (src/bridge/owner-status.ts
// requestFacts), what the consoles answered, and whether the page's WebSocket got through, as a list of green and amber lines,
// each amber one with the fix in one sentence and the place in docs/deploy-nas.md. It only reads: nothing about who can
// reach the server is changed from here.

import { t } from '../src/i18n/index.ts';

export interface RequestFacts {
  secure: boolean;
  fromThisComputer: boolean;
  realIp: boolean;
  host: string;
  hostTrusted: boolean;
  hostLocal: boolean;
}

export interface ConsoleFact {
  name: string;
  state: 'ready' | 'standby' | 'absent';
  canWake: boolean;
}

/** ok: green; warn: amber, with a fix; info: nothing to do, or nothing to tell from here. */
export type Level = 'ok' | 'warn' | 'info';

export interface Check {
  id: 'https' | 'real-ip' | 'websocket' | 'host' | 'console' | 'wake';
  level: Level;
  text: string;
  fix?: string;
}

/** The checks, in the order of setting up (docs/deploy-nas.md). `websocket`: null while the page is still trying. */
export function installChecks(f: { request: RequestFacts; consoles: ConsoleFact[]; websocket: boolean | null }): Check[] {
  const r = f.request;
  const out: Check[] = [];
  const proxyFix = t('In the reverse proxy rule (docs/deploy-nas.md, Setting it up, step 3).');

  if (r.secure) out.push({ id: 'https', level: 'ok', text: t('The page came over HTTPS.') });
  else if (r.hostLocal) out.push({ id: 'https', level: 'info', text: t('Opened on the server itself: HTTPS matters for the other devices. Open the page under its HTTPS name to check it.') });
  else out.push({ id: 'https', level: 'warn', text: t('The page did not come over HTTPS: phones will not show the picture.'), fix: t('Make the proxy rule HTTPS with a certificate, and add the header X-Forwarded-Proto = $scheme. {where}', { where: proxyFix }) });

  if (!r.fromThisComputer) out.push({ id: 'real-ip', level: 'info', text: t('The bridge serves HTTPS itself here, so no proxy passes addresses on.') });
  else if (r.realIp) out.push({ id: 'real-ip', level: 'ok', text: t('The proxy passes on each visitor\'s address (X-Real-IP).') });
  else if (r.hostLocal) out.push({ id: 'real-ip', level: 'info', text: t('Opened on the server itself: whether the proxy sends X-Real-IP shows only through the proxy.') });
  else out.push({ id: 'real-ip', level: 'warn', text: t('The proxy does not send X-Real-IP: wrong passwords from one visitor slow down everybody.'), fix: t('Add the custom header X-Real-IP = $remote_addr. {where}', { where: proxyFix }) });

  if (f.websocket === null) out.push({ id: 'websocket', level: 'info', text: t('Trying a WebSocket connection…') });
  else if (f.websocket) out.push({ id: 'websocket', level: 'ok', text: t('WebSocket connections get through.') });
  else out.push({ id: 'websocket', level: 'warn', text: t('WebSocket connections do not get through: the picture cannot start.'), fix: t('Add the WebSocket headers (the WebSocket preset). {where}', { where: proxyFix }) });

  if (r.hostLocal) out.push({ id: 'host', level: 'info', text: t('Opened under a local name ({host}). Open the page under its HTTPS name to check the name.', { host: r.host }) });
  else if (r.hostTrusted) out.push({ id: 'host', level: 'ok', text: t('The name {host} is one the server was told to trust.', { host: r.host }) });
  else out.push({ id: 'host', level: 'warn', text: t('The name {host} was not given with --trust-host.', { host: r.host }), fix: t('Add --trust-host {host} to the container\'s arguments (docs/deploy-nas.md, Setting it up, step 1).', { host: r.host }) });

  const answering = f.consoles.filter((c) => c.state !== 'absent');
  if (f.consoles.length === 0) out.push({ id: 'console', level: 'warn', text: t('No PS5 is registered yet.'), fix: t('Register it on the PS5 page (docs/deploy-nas.md, Setting it up, step 4, to move a registration here).') });
  else if (answering.length > 0) out.push({ id: 'console', level: 'ok', text: answering.map((c) => (c.state === 'ready' ? t('{name} answers and is on.', { name: c.name }) : t('{name} answers in rest mode.', { name: c.name }))).join(' ') });
  else out.push({ id: 'console', level: 'warn', text: t('{name} does not answer.', { name: f.consoles[0]!.name }), fix: t('Check that it is on or in rest mode and in the same home network as the server.') });

  const sleeping = f.consoles.find((c) => c.state === 'standby');
  const unusable = f.consoles.find((c) => !c.canWake);
  if (unusable) out.push({ id: 'wake', level: 'warn', text: t('The registration of {name} cannot wake it from rest mode.', { name: unusable.name }), fix: t('Register it again from the PS5 page.') });
  else if (sleeping) out.push({ id: 'wake', level: 'ok', text: t('{name} answers in rest mode, so it can be woken from here.', { name: sleeping.name }) });
  else if (answering.length > 0) out.push({ id: 'wake', level: 'info', text: t('Waking from rest mode shows the next time the PS5 is in rest mode.') });
  else if (f.consoles.length > 0) out.push({ id: 'wake', level: 'warn', text: t('A PS5 in rest mode has to stay in the network to be woken.'), fix: t('On the PS5: Settings → System → Power Saving → Features Available in Rest Mode: turn on Stay Connected to the Internet and Enable Turning On PS5 from Network.') });
  return out;
}
