import { agentDisplayName, findWorkflowTask } from '../agents/registry.ts';
import { jobDisplayName } from '../jobs/registry.ts';

/** Renderer-only lookup: consult loaded records without importing execution managers. */
export function displayNameOf(id: string, runId?: string): string {
  if (id.startsWith('agent_')) return agentDisplayName(id, runId);
  if (id.startsWith('job_')) return jobDisplayName(id);
  if (id.startsWith('wf_')) return findWorkflowTask(id)?.workflowName ?? id;
  return id;
}
