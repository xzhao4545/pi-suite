import { stopTrackedSync, type Tracked } from './backends/process.ts';
import { isTerminal, settleExit } from './state.ts';
import type { HandsFreeSupervisor, HandsFreeUpdate } from './monitors/hands-free.ts';
import type { JobMonitor, MonitorEvent } from './monitors/runtime.ts';
import type { JobSummary, StopResult } from './types.ts';

/** In-process lifecycle state, separate from the persisted and displayable job summary. */
export type Owned = {
  job: JobSummary; cleanupOwner?: string; run?: Tracked; launched: boolean; ready: PromiseWithResolvers<void>;
  settlement?: Promise<void>;
  stopPromise?: Promise<StopResult>; stopDone?: boolean; cleanupSettled?: boolean;
  stopDeadline?: number; stopController?: AbortController; stopTimer?: NodeJS.Timeout;
  timeoutTimer?: NodeJS.Timeout;
  saveQueue: Promise<void>; dirty?: boolean; saving?: boolean; saveAttempts?: number; retryAt?: number; persistenceError?: string;
  deleting?: boolean;
  inputQueue: Promise<void>;
  /** Set while the user types in the terminal view; model input is refused until control returns. */
  userControl?: boolean;
  watcher?: JobMonitor;
  supervisor?: HandsFreeSupervisor;
  pendingUpdate?: HandsFreeUpdate;
  /** Monitor events not yet delivered to the model, newest last, capped for the notice digest. */
  pendingEvents: MonitorEvent[];
};

/** Events kept for one notice; the count still covers every undelivered event. */
export const NOTICE_EVENTS = 10;

/** Synchronous exit fallback for a record that did not settle or save during quit. */
export function prepareExitRecord(item: Owned, deadline: number): boolean {
  const job = item.job;
  const unsettled = !isTerminal(job.state) || job.cleanup.state === 'pending' || job.cleanup.state === 'unconfirmed' && !job.cleanup.rootExited;
  if (!unsettled && !item.dirty) return false;
  if (unsettled && item.run && !item.cleanupSettled) {
    job.stopReason ??= 'quit';
    job.cleanup = stopTrackedSync(item.run, deadline);
    if (!isTerminal(job.state)) {
      job.state = job.cleanup.rootExited ? settleExit(item.run.exitObserved ?? { code: null, signal: null }, job.stopReason) : 'stopping';
      job.endedAt ??= new Date().toISOString();
    }
  } else if (unsettled && !item.run) { job.cleanup.state = 'unconfirmed'; job.cleanup.error = 'Pi exited during job startup'; }
  return true;
}
