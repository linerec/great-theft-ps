// SPDX-License-Identifier: AGPL-3.0-only
//
// The address the browser opens for a run of the page's own checks (tools/e2e-browser.mjs, tools/e2e-look.mjs), and how a
// run that was asked to draw the picture in a worker is told from one that did not. Apart from those scripts, which start a
// bridge and a browser when they are loaded, so that this can be tested.

/** `E2E_WORKER=1` (anything but nothing and 0) asks for the page's ?worker=1: the picture decoded and drawn by a worker. */
export function workerAsked(env = process.env) {
  return env.E2E_WORKER !== undefined && env.E2E_WORKER !== '' && env.E2E_WORKER !== '0';
}

/** The page of `bridgeUrl` with `query` (what the page is to do: "e2e=1"), and the worker when the environment asks for it. */
export function e2ePageUrl(bridgeUrl, query, env = process.env) {
  return `${bridgeUrl}?${query}${workerAsked(env) ? '&worker=1' : ''}`;
}

/**
 * Did the page say, as a check that passed, that a worker drew its picture? The page only makes that check when it does
 * use the worker (web/tester.ts), so a run where the flag was lost on the way has no such line and fails.
 */
export function workerDrew(lines) {
  return Array.isArray(lines) && lines.some((l) => typeof l === 'string' && l.startsWith('ok') && l.includes('drawn by a worker'));
}
