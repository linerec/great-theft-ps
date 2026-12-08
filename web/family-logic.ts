// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions behind the owner's family controls in web/account-ui.ts that need no browser, so that they are tested:
// the one-click schedules, how a length of time is said, and the week view.

import { getLang, LOCALES, t } from '../src/i18n/index.ts';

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
