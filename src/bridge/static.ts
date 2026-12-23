// SPDX-License-Identifier: AGPL-3.0-only
//
// Static file serving for the web client, shared by the dev server and the bridge.
// Only web/ and src/ are served. TypeScript is served as JavaScript with its types stripped on the fly.

import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
/** Files that are bytes, not text: read as they are (reading them as text would change them). */
const BINARY = new Set(['.png']);

export const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
};

export function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: string | Uint8Array): void {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

/** True if `host` (a Host header) is a loopback name on this port. */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  const h = (host ?? '').toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

/** A Host or Origin host without its port, lower case: "Name.ts.net:443" -> "name.ts.net". */
export function hostName(host: string | undefined): string {
  return (host ?? '').toLowerCase().replace(/:\d+$/, '');
}

const isLoopbackAddress = (a: string): boolean => a === '127.0.0.1' || a === 'localhost' || a === '::1';
const isWildcardAddress = (a: string): boolean => a === '0.0.0.0' || a === '::';

/**
 * Should the bridge answer a request that names this Host? It keeps a web page from reaching the bridge under another
 * name (DNS rebinding: a page on evil.example whose name is made to point at this computer).
 *
 *  - bound to loopback: loopback names on the bridge's port, and the trusted names (a proxy on this computer);
 *  - bound beyond loopback, nothing trusted: every name, as before; the token is the protection;
 *  - bound beyond loopback, names trusted: only those names and the address the bridge is bound to (plus the loopback
 *    names when it listens on every address).
 */
export function hostAllowed(host: string | undefined, o: { bound: string; port: number; trusted: readonly string[] }): boolean {
  const bound = o.bound.toLowerCase().replace(/^\[|\]$/g, '');
  const name = hostName(host).replace(/^\[|\]$/g, '');
  if (isLoopbackAddress(bound)) return isLoopbackHost(host, o.port) || o.trusted.includes(name);
  if (o.trusted.length === 0) return true;
  if (o.trusted.includes(name)) return true;
  if (isWildcardAddress(bound)) return isLoopbackHost(host, o.port);
  return name === bound;
}

/**
 * Is this request from the page itself? Same origin as the Host it was sent to, or from a host name the person
 * starting the bridge said to trust (a local HTTPS proxy such as `tailscale serve` in front of it: some proxies pass
 * the public Host on, some replace it with the local one, so the Origin is checked against the trusted names too).
 */
export function originAllowed(origin: string | undefined, host: string | undefined, trusted: readonly string[]): boolean {
  if (origin === undefined) return true; // not a browser page: the token and the Host check do the work
  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return originHost === (host ?? '').toLowerCase() || trusted.includes(hostName(originHost));
}

export async function handleStatic(req: IncomingMessage, res: ServerResponse, root: string): Promise<void> {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { 'Content-Type': 'text/plain', Allow: 'GET, HEAD' }, 'Method not allowed');
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/web/index.html';

    const file = path.resolve(root, `.${pathname}`);
    const rel = path.relative(root, file);
    const allowed = rel.startsWith(`web${path.sep}`) || rel.startsWith(`src${path.sep}`);
    if (!allowed || rel.startsWith('..') || path.isAbsolute(rel)) {
      return send(res, 404, { 'Content-Type': 'text/plain' }, 'Not found');
    }
    const ext = path.extname(file).toLowerCase();
    const type = CONTENT_TYPES[ext];
    if (!type) return send(res, 404, { 'Content-Type': 'text/plain' }, 'Not found');

    if (BINARY.has(ext)) {
      const bytes = await readFile(file);
      return send(res, 200, { 'Content-Type': type }, req.method === 'HEAD' ? undefined : bytes);
    }
    const source = await readFile(file, 'utf8');
    const body = ext === '.ts' ? stripTypeScriptTypes(source, { mode: 'strip' }) : source;
    // The service worker (notifications) lives in /web/ but looks after the whole site, the home screen app's scope.
    const extra: Record<string, string> = pathname === '/web/sw.ts' ? { 'Service-Worker-Allowed': '/' } : {};
    send(res, 200, { 'Content-Type': type, ...extra }, req.method === 'HEAD' ? undefined : body);
  } catch (error) {
    if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') return send(res, 404, { 'Content-Type': 'text/plain' }, 'Not found');
    console.error(error);
    send(res, 500, { 'Content-Type': 'text/plain' }, `Server error: ${(error as Error)?.message ?? error}`);
  }
}
