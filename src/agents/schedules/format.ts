import { displayTimeZone, timeText } from '../../ui/format.ts';
import type { ScheduleSpec } from './parse.ts';

/** Pending calls still have the original argument, including relative one-shots. */
export function scheduleText(schedule: string, type?: ScheduleSpec['scheduleType']): string {
  if (type === 'once' || (!type && /^\d{4}-\d\d-\d\dT/.test(schedule) && Number.isFinite(Date.parse(schedule)))) return timeText(schedule);
  if (type === 'cron' || (!type && schedule.trim().split(/\s+/).length === 6)) {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (local !== displayTimeZone()) return `${schedule} (${local})`;
  }
  return schedule;
}
