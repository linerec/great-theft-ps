// SPDX-License-Identifier: AGPL-3.0-only
//
// A short name for the browser and device a request came from ("Chrome on Windows", "Safari on iPhone"), for the
// owner's list of where an account is logged in and what it played. This project's own. It is read from the browser's
// own description (User-Agent), which a browser can be set to lie about: a hint, not proof.

export function deviceName(userAgent: string | undefined): string {
  const ua = String(userAgent ?? '').slice(0, 400);
  if (!ua) return 'unknown';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Macintosh|Mac OS X/.test(ua)
              ? 'Mac'
              : /PlayStation/.test(ua)
                ? 'PlayStation'
                : /Linux/.test(ua)
                  ? 'Linux'
                  : 'unknown';
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? 'Edge'
    : /SamsungBrowser\//.test(ua)
      ? 'Samsung Internet'
      : /(OPR|Opera)\//.test(ua)
        ? 'Opera'
        : /(Firefox|FxiOS)\//.test(ua)
          ? 'Firefox'
          : /(Chrome|CriOS)\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'browser';
  return os === 'unknown' ? browser : `${browser} on ${os}`;
}
