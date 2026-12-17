import type { Execution } from './types.ts';

/** The Dock and Runs already tick; don't publish a manager event every second. */
export function retryStatus(run?: Execution): string | undefined {
  if (run?.record.state !== 'running' || !run.retry) return;
  const { attempt, max, deadline } = run.retry;
  return `retry ${attempt}/${max} · ${Math.max(0, Math.ceil((deadline - performance.now()) / 1000))}s`;
}
