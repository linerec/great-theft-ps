// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions behind the owner's family controls in web/account-ui.ts that need no browser, so that they are tested:
// the one-click schedules, how a length of time is said, and the week view.

import { getLang, LOCALES, N_, t } from '../src/i18n/index.ts';

/** "45 min", "1 h", "1 h 30 min", in the language in use. */
export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return t('{minutes} min', { minutes: rest });
  return rest === 0 ? t('{hours} h', { hours }) : t('{hours} h {minutes} min', { hours, minutes: rest });
}

/** A schedule the owner can pick with one click: minutes on weekdays, and on Saturdays and Sundays. */
export interface SchedulePreset {
  weekday: number;
  weekend: number;
}

/** The common ones for children: a little on school days, more at the weekend. */
export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  { weekday: 30, weekend: 120 },
  { weekday: 60, weekend: 180 },
  { weekday: 120, weekend: 240 },
];

/** "Weekdays 1 h, weekend 3 h". */
export const presetLabel = (p: SchedulePreset): string => t('Weekdays {weekday}, weekend {weekend}', { weekday: formatMinutes(p.weekday), weekend: formatMinutes(p.weekend) });

/** Puts a schedule into the owner's fields. Nothing is saved: the owner looks at it and presses Save. */
export function fillPreset(p: SchedulePreset, fields: { daily: { value: string }; weekend: { value: string } }): void {
  fields.daily.value = String(p.weekday);
  fields.weekend.value = String(p.weekend);
}

// ---------------------------------------------------------------- the owner's week view

/** A day (YYYY-MM-DD) as a column of the week view: its short weekday name in the language in use, or "Today". */
export function dayLabel(day: string, today: boolean): string {
  if (today) return t('Today');
  return new Intl.DateTimeFormat(LOCALES[getLang()], { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
}

export interface WeekRow {
  name: string;
  /** Minutes played on each day, oldest first. */
  minutes: number[];
  total: number;
  /** Each day as a share (0 to 100) of the longest day in the whole table, for a bar under the number. */
  fill: number[];
}

/** The rows of the week view from what the bridge sends (`week.people` of GET /api/users: seconds per day). */
export function weekRows(people: ReadonlyArray<{ name: string; seconds: readonly number[] }>): WeekRow[] {
  const longest = Math.max(1, ...people.flatMap((p) => p.seconds));
  return people.map((p) => ({
    name: p.name,
    minutes: p.seconds.map((s) => Math.round(s / 60)),
    total: Math.round(p.seconds.reduce((a, b) => a + b, 0) / 60),
    fill: p.seconds.map((s) => Math.round((s / longest) * 100)),
  }));
}

// ---------------------------------------------------------------- where an account is used (the owner's view)

export type Place = 'here' | 'home-network' | 'elsewhere' | 'unknown';

/**
 * Where an address is, as far as the owner can tell: the same as the owner's own address now ("here": at home, when the
 * owner looks from home), an address of a home network (a private range, which only a device inside a network the server
 * is on has), or somewhere else. A friend's phone at the friend's house is "elsewhere".
 */
export function placeOf(ip: string | null | undefined, here: string | null | undefined): Place {
  const a = String(ip ?? '').replace(/^::ffff:/i, '').toLowerCase();
  if (!a || a === 'unknown') return 'unknown';
  if (here && a === String(here).replace(/^::ffff:/i, '').toLowerCase()) return 'here';
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (v4) {
    const x = Number(v4[1]);
    const y = Number(v4[2]);
    if (x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127)) return 'home-network';
    return 'elsewhere';
  }
  if (a === '::1' || a.startsWith('fd') || a.startsWith('fc') || a.startsWith('fe80:')) return 'home-network';
  return 'elsewhere';
}

export const PLACE_TEXT: Record<Place, string> = {
  here: N_('same place as you now'),
  'home-network': N_('home network'),
  elsewhere: N_('somewhere else'),
  unknown: N_('not known'),
};

/** A moment for the owner's lists: "12/21 19:05" in the language in use (the browser's time zone). */
export function formatWhen(ms: number | null): string {
  if (ms === null || !(ms > 0)) return t('before this was recorded');
  return new Intl.DateTimeFormat(LOCALES[getLang()], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}
