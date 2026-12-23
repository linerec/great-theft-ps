// SPDX-License-Identifier: AGPL-3.0-only
//
// The service worker: only for notifications (src/bridge/web-push.ts). This project's own. It does not touch page loads
// (no fetch handler), so the page works exactly as without it.
//
// A push shows a notification (iOS takes away the permission of a web app that receives a push and shows nothing). Tapping
// it brings the page to the front, or opens it, at the address the message names: for a request for more time that is
// "/#requests", which opens the owner's list of requests (web/account-ui.ts).

const sw = self as unknown as {
  registration: { showNotification(title: string, o: Record<string, unknown>): Promise<void> };
  clients: {
    matchAll(o: Record<string, unknown>): Promise<Array<{ url: string; focus(): Promise<unknown>; postMessage(m: unknown): void }>>;
    openWindow(url: string): Promise<unknown>;
    claim(): Promise<void>;
  };
  location: Location;
  skipWaiting(): Promise<void>;
  addEventListener(type: string, fn: (e: any) => void): void;
};

sw.addEventListener('install', () => void sw.skipWaiting());
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

sw.addEventListener('push', (e) => {
  let d: { title?: string; body?: string; url?: string; tag?: string } = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(sw.registration.showNotification(d.title || 'Great Theft P.S', { body: d.body || '', tag: d.tag, icon: '/web/icon-192.png', data: { url: d.url || '/' } }));
});

sw.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', sw.location.origin);
  if (url.origin !== sw.location.origin) return;
  e.waitUntil(
    (async () => {
      const open = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const page = open.find((c) => new URL(c.url).origin === url.origin);
      if (page) {
        await page.focus();
        page.postMessage({ type: 'gtp-open', url: url.pathname + url.hash });
        return;
      }
      await sw.clients.openWindow(url.href);
    })(),
  );
});
