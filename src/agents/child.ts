import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { SessionBinding } from '../runtime/binding.ts';
import { Notifications } from '../runtime/notifications.ts';
import { WaitRegistry, registerWait } from '../runtime/wait.ts';
import { Dock } from '../ui/dock.ts';
import { StatusPublisher } from '../ui/status.ts';
import { TasksModule } from '../tasks/index.ts';
import { registerTaskTools } from '../tasks/tools.ts';
import { JobsModule } from '../jobs/index.ts';
import { registerJobTools } from '../jobs/tools.ts';
import { askSchema, type AskParams } from '../ask/schema.ts';
import { registerBoundTool } from '../runtime/tools.ts';
import { askRenderers } from '../ask/tool-render.ts';
import { askToolResult } from '../ask/result.ts';
import { askParent } from './questions.ts';
import { AgentsModule } from './index.ts';
import { registerAgentTools } from './tools.ts';
import type { AgentManager } from './manager.ts';
import type { Execution } from './types.ts';
import { registerFallbackRetry } from '../runtime/fallback-retry.ts';
import { autoResumeError } from './retry.ts';
import { loadConfig } from '../runtime/config.ts';
import { registerSuiteRenderers } from '../runtime/renderers.ts';
import { publishSessionReferences, registerSessionUse } from '../runtime/cleanup/session-use.ts';
import type { SessionUse } from '../runtime/cleanup/occupancy.ts';

/** Child tools own a private list; only an explicit assigned scope can update parent progress. */
export async function childSuite(pi: ExtensionAPI, run: Execution, manager: AgentManager): Promise<void> {
  // Child loaders exclude the main suite factory. Register display before bound tools so
  // child/history lookup shares the same definitions without rereading an arbitrary target cwd.
  registerSuiteRenderers(pi, run.config.ui.highlightBuiltinCommands);
  const config = run.config, binding = new SessionBinding(), dock = new Dock();
  const status = new StatusPublisher(dock), notices = new Notifications(pi, binding), waits = new WaitRegistry();
  const recovery = config.runtime.openAIResponsesAutoRecovery
    ? (await import('../runtime/responses/index.ts')).registerResponsesRecovery(pi, binding, true) : undefined;
  const tasks = config.modules.tasks ? new TasksModule(binding, dock, { persisted: run.record.persisted,
    assigned: run.record.taskId && run.parent.taskStore ? { id: run.record.taskId, generation: run.record.taskGeneration, store: run.parent.taskStore } : undefined }) : undefined;
  const agents = new AgentsModule(pi, binding, notices, status, tasks, run, manager);
  const creatorRoots = () => binding.current ? agents.visibleRunIds(binding.current.ctx) : [];
  const jobs = config.modules.jobs ? new JobsModule(binding, notices, status, creatorRoots) : undefined;
  const ask = { ask: (params: AskParams, _ctx: unknown, _config: unknown, signal?: AbortSignal) => askParent(run, params, config.ask.timeout, manager.changed, signal) };
  registerBoundTool(pi, { ...askRenderers('Ask parent'), name: 'ask_user', label: 'Ask parent', parameters: askSchema, executionMode: 'sequential',
    description: 'Ask your direct parent and wait for an answer. A timeout or cancellation is never consent; it ends this run without an answer.',
    async execute(_id, params, signal) {
      const { result, questions } = await ask.ask(params, undefined, undefined, signal);
      return { ...askToolResult(params, questions, result, 'parent'), terminate: result.status !== 'answered' };
    } }, 'initial');
  if (tasks) { registerTaskTools(pi, tasks); tasks.registerReminders(pi, () => config, notices); }
  if (jobs) {
    const viewer = { jobs, dock, notifications: notices, keys: () => config.jobs };
    registerJobTools(pi, jobs, viewer, { config: () => config, tasks, cleanupOwner: run.record.ownerSessionId,
      creator: { agentId: run.record.id, runId: run.record.runId,
        ancestors: [...run.record.ancestors, ...run.record.workflowId ? [run.record.workflowId] : []] } });
    waits.register(jobs);
  }
  // Read fresh type settings for each nested start; the parent's own tool list stays fixed.
  if (run.type.allowedSubagents && !run.isolated && run.record.ancestors.length + 1 < config.agents.maxDepth) {
    // Turning off job tools does not erase jobs created before reload. This unbound
    // facade reads the same process owner without registering tools or notifications.
    registerAgentTools(pi, agents, waits, () => loadConfig(run.configCwd), undefined, jobs ?? new JobsModule(binding, notices, status));
  }
  waits.register(agents); registerWait(pi, waits);
  let use: SessionUse | undefined;
  publishSessionReferences(pi, () => use);
  pi.on('session_start', async (_event, ctx) => {
    use = await registerSessionUse(getAgentDir(), ctx, run.record.ownerSessionId);
    binding.bind(ctx);
    recovery?.reset(ctx);
    await tasks?.bind(ctx, { reason: 'startup' });
    run.taskStore = tasks?.scope(ctx);
    agents.bind(); jobs?.bind();
  });
  pi.on('input', event => { if (event.streamingBehavior === 'steer') waits.userSteered(); });
  pi.on('message_start', event => { if (event.message.role === 'user') waits.steeringDelivered(); });
  pi.on('session_tree', (_event, ctx) => { recovery?.reset(ctx); });
  // Ordinary children already requeue selected failures as new runs. Workflow
  // children cannot requeue, so keep their retries inside the current run.
  const retry = config.runtime.fallbackRetry ? registerFallbackRetry(pi, recovery, run.record.workflowId ? undefined : autoResumeError) : undefined;
  notices.registerTurnDelivery();
  pi.on('agent_before_settle', event => {
    const repair = recovery?.beforeSettle(event) ?? retry?.(event);
    return notices.beforeSettle(repair ? { ...event, ...repair } : event) ?? repair;
  });
  pi.on('agent_settled', () => { recovery?.settled(); waits.steeringDelivered(); notices.flush(); });
  pi.on('session_shutdown', async () => {
    // The child owns its bindings, while the shared job/agent runtimes belong to the Pi process.
    recovery?.reset();
    agents.detach(); jobs?.detach(); tasks?.detach(); notices.detach(); binding.revoke();
    await use?.release(); use = undefined;
  });
}
