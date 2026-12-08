// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions behind the owner's family controls in web/account-ui.ts that need no browser, so that they are tested:
// the one-click schedules and how a length of time is said.

import { t } from '../src/i18n/index.ts';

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
