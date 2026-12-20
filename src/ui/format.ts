const pad = (value: number): string => String(value).padStart(2, '0');

export function displayClock(timeZone?: string) {
  const display = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'longOffset',
  });
  // Ask ICU for the offset at this instant, not today's offset (repeated DST hours).
  const format = (value: string | number, milliseconds = false): string => {
    const date = new Date(value);
    const p = Object.fromEntries(display.formatToParts(date).map(({type, value}) => [type, value]));
    const fraction = milliseconds ? `.${String(date.getUTCMilliseconds()).padStart(3, '0')}` : '';
    return `${p.year.padStart(4, '0')}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${fraction} UTC${p.timeZoneName.slice(3, 9) || '+00:00'}`;
  };
  return Object.assign(format, { timeZone: display.resolvedOptions().timeZone });
}
export type DisplayClock = ReturnType<typeof displayClock>;
export const timeText = displayClock();

/** Show only completed units so a live timer never advances early. */
export function elapsedText(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${pad(seconds % 60)}s`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${pad(minutes % 60)}m`;

  return `${Math.floor(hours / 24)}d${pad(hours % 24)}h`;
}

const countUnits = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']] as const;

/** Truncate to tenths so a compact count never shows tokens not yet used. */
export function countText(n: number): string {
  for (const [unit, suffix] of countUnits) {
    if (n >= unit) return `${Math.floor(n / (unit / 10)) / 10}${suffix}`;
  }
  return String(n);
}
