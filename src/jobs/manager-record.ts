import type { Tracked } from './backends/process.ts';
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
