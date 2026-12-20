import { createBashToolDefinition, createPowerShellToolDefinition, type ExtensionAPI, type ToolRenderers } from '@earendil-works/pi-coding-agent';
import { bindRendererClock, rendererClock, registerToolRenderers } from './tools.ts';
import * as tasks from '../tasks/render.ts';
import * as jobs from '../jobs/render.ts';
import * as agents from '../agents/render.ts';
import { STRUCTURED_OUTPUT_TOOL_NAME, structuredOutputRenderers } from '../agents/output/tool.ts';
import * as goal from '../goal/render.ts';
import { askRenderers } from '../ask/tool-render.ts';
import { WORKFLOW_ENTRY_TYPE } from '../agents/workflow/entry.ts';
import { workflowEntryRenderer, workflowRenderers } from '../agents/workflow/render.ts';
import { waitRenderers } from './wait-render.ts';
import { displayClock, timeText, type DisplayClock } from '../ui/format.ts';
import { loadConfig } from './config.ts';
import { notificationRenderer } from './notification-render.ts';
import { builtinCommandRenderers } from '../ui/rendering/builtin-command.ts';

/** Display definitions load with the extension; they neither admit nor execute tools.
 * Children pass their admitted config snapshot (or an owner-supplied provider), not execution cwd.
 */
export function registerSuiteRenderers(pi: ExtensionAPI, commandHighlight?: boolean | (() => boolean), childClock = timeText): void {
  goal.registerGoalMessageRenderers(pi);
  pi.registerMessageRenderer('pi-suite:notification', notificationRenderer);
  pi.registerEntryRenderer(WORKFLOW_ENTRY_TYPE, workflowEntryRenderer);
  // Factory scope has no session cwd. Freeze each context's saved option on first display;
  // /reload creates a fresh registry, including when history is rebuilt before session_start.
  const options = new Map<string, boolean>();
  const enabled = commandHighlight === undefined ? (cwd: string) => {
    if (!options.has(cwd)) options.set(cwd, loadConfig(cwd).ui.highlightBuiltinCommands);
    return options.get(cwd)!;
  } : typeof commandHighlight === 'boolean' ? () => commandHighlight : commandHighlight;
  // Before binding, only the card's cwd is available. Once bound, collected child
  // transcripts use the viewing host's clock, not the child's execution directory.
  const history = new Map<string, DisplayClock>();
  const clockFor = (cwd: string) => {
    const bound = rendererClock(pi);
    if (bound) return bound;
    if (!history.has(cwd)) history.set(cwd, displayClock(loadConfig(cwd).ui.timeZone));
    return history.get(cwd)!;
  };
  const clocked = (build: (clock: DisplayClock) => ToolRenderers): ToolRenderers => {
    const cache = new WeakMap<DisplayClock, ToolRenderers>();
    const forCard = (cwd: string) => {
      const clock = clockFor(cwd);
      if (!cache.has(clock)) cache.set(clock, build(clock));
      return cache.get(clock)!;
    };
    return {
      renderCall(args, theme, ctx) { return forCard(ctx.cwd).renderCall!(args, theme, ctx); },
      renderResult(result, options, theme, ctx) { return forCard(ctx.cwd).renderResult!(result, options, theme, ctx); },
    };
  };
  if (commandHighlight !== undefined) bindRendererClock(pi, childClock);
  else {
    pi.on('session_shutdown', () => { history.clear(); bindRendererClock(pi, undefined); });
    pi.on('session_start', (_event, ctx) => {
      // Capture before Settings can save a new value, even if no command tool has been drawn yet.
      enabled(ctx.cwd);
    });
  }
  // The public factories expose native display slots. Only those slots enter the history lookup;
  // their execute functions are neither registered nor called, just as in Transcript's native lookup.
  const slots = ({ renderCall, renderResult, renderShell }: ToolRenderers): ToolRenderers => ({ renderCall, renderResult, renderShell });
  registerToolRenderers(pi, {
    bash: slots(createBashToolDefinition(process.cwd()) as unknown as ToolRenderers),
    powershell: slots(createPowerShellToolDefinition(process.cwd()) as unknown as ToolRenderers),
    task_list: tasks.listRenderers, task_get: tasks.getRenderers, task_edit: tasks.editRenderers,
    job_start: jobs.startRenderers, job_list: jobs.listRenderers, job_get: clocked(jobs.getFor),
    job_read: clocked(jobs.readFor), job_write: jobs.writeRenderers, job_stop: jobs.stopRenderers,
    agent_start: clocked(agents.startFor), agent_list: agents.listRenderers, agent_get: clocked(agents.getFor),
    agent_read: agents.readRenderers, agent_send: agents.sendRenderers, agent_stop: agents.stopRenderers,
    [STRUCTURED_OUTPUT_TOOL_NAME]: structuredOutputRenderers,
    agent_workflow: workflowRenderers(), ask_user: askRenderers(), wait: waitRenderers,
    goal_complete: goal.completeRenderers, goal_blocked: goal.blockedRenderers, goal_wait: goal.waitRenderers,
  }, { bash: base => builtinCommandRenderers(base, 'bash', enabled),
    powershell: base => builtinCommandRenderers(base, 'powershell', enabled) });
}
