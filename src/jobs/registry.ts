import { resolve } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ControlBridge } from './control.ts';
import type { JobManager } from './manager.ts';
import { displayName } from './launch/name.ts';

// Reload keeps the current manager; only acquisitions may retire an incompatible owner.
export const PROTOCOL_VERSION = 11;
export type Registration = {
  protocolVersion: number; agentDir: string; requestedAgentDir?: string;
  manager: JobManager; control: ControlBridge; exitListener: () => void;
};
export const key = Symbol.for('pi-suite.jobs.runtime');
export const globals = globalThis as typeof globalThis & { [key]?: Registration };

export function compatible(value: unknown): value is Registration {
  if (!value || typeof value !== 'object' || !('protocolVersion' in value) || !('agentDir' in value) ||
    typeof value.agentDir !== 'string' || !('manager' in value)) return false;
  const manager: unknown = value.manager;
  return value.protocolVersion === PROTOCOL_VERSION && !!manager && typeof manager === 'object' &&
    'subscribe' in manager && typeof manager.subscribe === 'function';
}

/** Read only the current slot; acquisition already resolved the configured path against the filesystem. */
// A same-protocol owner from before this display query may not expose find yet.
export function existingRuntime(agentDir: string): Pick<JobManager, 'find'> | undefined {
  const existing = globals[key], requested = resolve(agentDir);
  if (compatible(existing) && (existing.agentDir === requested || existing.requestedAgentDir === requested) &&
    !existing.manager.closed && typeof existing.manager.find === 'function') return existing.manager;
}

export function jobDisplayName(id: string): string {
  if (!id?.startsWith('job_')) return id;
  const job = existingRuntime(getAgentDir())?.find(id);
  return job ? displayName(job) : id;
}
