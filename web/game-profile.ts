// SPDX-License-Identifier: AGPL-3.0-only
//
// A profile per game, chosen by itself. The console says which game it is running when it answers a search on the
// network (`running-app-titleid`, `running-app-name`; src/console/discovery.ts), and the bridge passes that on in
// GET /api/discover. A profile saved while a game is known keeps the game's title id (`game.id`); when that game is seen
// running again, the page switches to it. This project's own.
//
// STATUS: the headers are read the way chiaki-ng reads them. A real PS5 (system 14.40, 2026-12-07) did NOT send them:
// with a game running and no stream, its answer had only host-id, host-name, host-type, host-request-port,
// system-version and the protocol version. So on a PS5 the game is never known and a profile is never switched to by
// itself; a PS4 may still send them (not tried). Another source (the PSN presence of the account) would be needed.

import type { Profile } from '../src/engine/profile.ts';

export interface RunningTitle {
  /** The console's title id ("PPSA01234_00", "CUSA00001"). */
  id: string;
  /** The game's name as the console gives it. */
  name: string;
}

const TITLE_ID = /^[A-Za-z0-9_]{4,32}$/;

/** The running game in an answer of /api/discover, or null when there is none (or it is not something this trusts). */
export function runningTitleOf(host: { titleId?: unknown; title?: unknown } | null | undefined): RunningTitle | null {
  const id = host?.titleId;
  if (typeof id !== 'string' || !TITLE_ID.test(id)) return null;
  const name = typeof host?.title === 'string' && host.title.trim() !== '' ? host.title.trim().slice(0, 80) : id;
  return { id, name };
}

/** The name of the saved profile for this game, or null. Names in order, so that the answer does not depend on how they were stored. */
export function profileForTitle(saved: Record<string, Profile>, titleId: string): string | null {
  return Object.keys(saved).sort().find((name) => saved[name]!.game.id === titleId) ?? null;
}

/**
 * The saved profiles after saving `profile` under `name`. One profile per game: a profile saved for a game takes the game
 * over from any other saved profile that had it (that one stays, without a game), so that "which profile for this game"
 * always has one answer, the latest.
 */
export function claimTitle(saved: Record<string, Profile>, name: string, profile: Profile): Record<string, Profile> {
  const out: Record<string, Profile> = {};
  for (const [other, p] of Object.entries(saved)) {
    out[other] = profile.game.id !== null && other !== name && p.game.id === profile.game.id ? { ...p, game: { ...p.game, id: null } } : p;
  }
  out[name] = profile;
  return out;
}
