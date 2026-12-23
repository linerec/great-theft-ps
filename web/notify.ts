// SPDX-License-Identifier: AGPL-3.0-only
//
// Turning notifications on for this device (the page side of src/bridge/web-push.ts). This project's own.
//
// On an iPhone or iPad a page can only get notifications when it was opened from the home screen (iOS 16.4 and later):
// in Safari itself there is no PushManager. So the page says what is possible here before it asks. The browser's own
// question ("Allow notifications?") is asked only when the person presses the button: iOS ignores it otherwise.

export type PushSupport = 'ok' | 'needs-home-screen' | 'unsupported' | 'denied';

export interface PushEnv {
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  permission: string;
  /** An iPhone or iPad (iPadOS says it is a Mac, but has touch). */
  apple: boolean;
  /** Opened from the home screen (display-mode standalone, or navigator.standalone on iOS). */
  standalone: boolean;
}

export function pushSupport(env: PushEnv): PushSupport {
  if (env.hasNotification && env.permission === 'denied') return 'denied';
  if (env.hasServiceWorker && env.hasPushManager && env.hasNotification) return 'ok';
  if (env.apple && !env.standalone) return 'needs-home-screen';
  return 'unsupported';
}

/** The server's key as the browser wants it. */
export function keyBytes(base64url: string): Uint8Array {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function browserPushEnv(): PushEnv {
  const nav = navigator as Navigator & { standalone?: boolean };
  const ua = String(nav.userAgent ?? '');
  const apple = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
  return {
    hasServiceWorker: 'serviceWorker' in nav,
    hasPushManager: typeof window !== 'undefined' && 'PushManager' in window,
    hasNotification: typeof Notification !== 'undefined',
    permission: typeof Notification !== 'undefined' ? Notification.permission : 'default',
    apple,
    standalone: nav.standalone === true || (typeof matchMedia === 'function' && (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches)),
  };
}

const SW_URL = '/web/sw.ts';

/** This device's subscription, if notifications are on here. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/**
 * Ask, register the service worker, subscribe with the server's key and tell the server. Call it from a button press.
 * Returns the subscription's JSON for the server, or why not.
 */
export async function subscribe(publicKey: string): Promise<PushSubscriptionJSON | 'denied' | 'failed'> {
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') return 'denied';
  try {
    const reg = await navigator.serviceWorker.register(SW_URL, { scope: '/' });
    await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as Uint8Array<ArrayBuffer> }));
    return sub.toJSON();
  } catch {
    return 'failed';
  }
}
