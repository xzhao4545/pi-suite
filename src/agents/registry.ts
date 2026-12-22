import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { parentModelRuntime } from './models.ts';
import type { AgentManager } from './manager.ts';
import type { OwnedWorkflowTask } from './workflow/entry.ts';
import type { WorkflowManager } from './workflow/manager.ts';
import { existingOwner } from '../runtime/owner.ts';

// Reloaded factories and display-only imports share the execution owners, not a
// second name cache that would need synchronization on every lifecycle change.
export const AGENT_OWNER = 'pi-suite.agents.runtime.v1';
export const WORKFLOW_OWNER = 'pi-suite.workflows.runtime.v1';

/** Pi 1.11 retires the outgoing ModelRuntime. Check the existing owners even if
 * a reload disabled their tools. Unread results and standalone jobs need no model. */
export function protectSessionWork(_event: unknown, ctx: ExtensionContext) {
  const dir = getAgentDir(), id = ctx.sessionManager.getSessionId();
  const work = [AGENT_OWNER, WORKFLOW_OWNER].some(key => {
    const sessions = existingOwner(key, dir)?.cleanupOwners?.();
    return sessions && [...sessions].includes(id);
  });
  if (!work || !('dispose' in parentModelRuntime(ctx))) return;
  ctx.ui.notify('Session switch cancelled. Wait for agents and workflows to finish or stop them in /subagents, then retry.', 'warning');
  return { cancel: true };
}

/** Query only: renderers and quit never acquire or replace an owner. */
export function existingAgentRuntime(agentDir: string): AgentManager | undefined {
  return existingOwner(AGENT_OWNER, agentDir) as AgentManager | undefined;
}

/** Only consult records already loaded in this process; renderers do not scan session files. */
export function agentDisplayName(id: string, runId?: string): string {
  if (!id?.startsWith('agent_')) return id;
  return existingAgentRuntime(getAgentDir())?.records()
    .find(record => record.id === id && (!runId || record.runId === runId) && !record.workflowId)?.name ?? id;
}

/** History can observe an existing owner without admitting the workflows module. */
export function findWorkflowTask(id: string): OwnedWorkflowTask | undefined {
  const owner = existingOwner(WORKFLOW_OWNER, getAgentDir()) as WorkflowManager | undefined;
  return owner?.tasks.get(id);
}
