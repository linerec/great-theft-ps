// SPDX-License-Identifier: AGPL-3.0-only
//
// What happens when an error reaches the top of the process that nothing caught. Node's own answer is to end the process,
// and with it the game of whoever is playing, for a fault that is usually in one request or one packet. So it is written
// down and the bridge carries on. A process that keeps failing is not carried: several in a short time end it, and the
// supervisor (tools/supervise.mjs) starts a fresh one.

export interface GuardOptions {
  log(line: string): void;
  /** Ends the process. */
  exit(code: number): void;
  now?(): number;
  /** This many errors within `windowMs` end the process. */
  limit?: number;
  windowMs?: number;
}

export function makeGuard(o: GuardOptions): (kind: 'uncaughtException' | 'unhandledRejection', error: unknown) => void {
  const now = o.now ?? Date.now;
  const limit = o.limit ?? 5;
  const windowMs = o.windowMs ?? 60_000;
  let recent: number[] = [];
  return (kind, error) => {
    const at = now();
    recent = recent.filter((t) => at - t < windowMs);
    recent.push(at);
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    o.log(`UNEXPECTED ERROR (${kind}), the bridge carries on: ${text}`);
    if (recent.length >= limit) {
      o.log(`${recent.length} unexpected errors within ${Math.round(windowMs / 1000)} s: ending, to be started afresh`);
      o.exit(1);
    }
  };
}
