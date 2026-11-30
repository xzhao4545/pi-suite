import type { Theme } from '@earendil-works/pi-coding-agent';

// Same frames, interval and colors as Pi's built-in `Working` loader. pi-tui does not export its defaults.
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const WORKING_INTERVAL_MS = 80;

/** One `⠇ Working` row. The frame follows the clock, so the caller only needs to re-render every interval. */
export function workingLine(theme: Theme, now = Date.now()): string {
  const frame = FRAMES[Math.floor(now / WORKING_INTERVAL_MS) % FRAMES.length];
  return `${theme.fg('accent', frame)} ${theme.fg('muted', 'Working')}`;
}
