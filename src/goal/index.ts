import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { RETRY_TRIGGER } from '../runtime/retry/command.ts';
import type { GoalManager } from './manager.ts';

export function registerGoalLifecycle(pi: ExtensionAPI, manager: GoalManager): void {
  pi.on('before_agent_start', async (event, ctx) => {
    const start = event.messageType === 'custom' ? event.message : undefined;
    const target = start?.customType === RETRY_TRIGGER ? (start.details as {targetId?: string} | undefined)?.targetId : undefined;
    await manager.beforeStart(start?.customType === 'pi-suite:notification' ? 'notification' : event.messageType, target);
    // Stop generating the legacy named section. Existing historical system text
    // stays intact; the latest persistent Goal message supersedes its permission.
    delete event.systemPromptOptions.sections['pi-suite-goal'];
    const message = manager.instruction(ctx);
    return message ? { message } : undefined;
  });
  pi.on('input', (event, ctx) => { if (event.source !== 'extension' && manager.contextView(ctx)) manager.activity.reset(); });
  pi.on('tool_execution_start', (event, ctx) => { if (manager.contextView(ctx)?.access === 'execute') manager.activity.toolStart(event); });
  pi.on('tool_execution_end', (event, ctx) => { if (manager.contextView(ctx)?.access === 'execute') manager.activity.toolEnd(event); });
  pi.on('agent_start', (_event, ctx) => manager.startRun(ctx));
  let failedEntryId: string | undefined;
  pi.on('turn_end', event => {
    // Keep the actual failed assistant entry, not a projection altered by later context edits.
    failedEntryId = event.outcome === 'error' ? event.messageEntryId : undefined;
  });
  pi.on('agent_end', event => {
    const message = event.messages.findLast(message => message.role === 'assistant');
    manager.endRun(message?.role === 'assistant' && message.stopReason === 'error' ? message.errorMessage ?? 'Model request failed' : undefined, failedEntryId);
    failedEntryId = undefined;
  });
  pi.on('message_end', (event, ctx) => manager.messageEnd(event, ctx));
  pi.on('ui_prompt_start', () => manager.userPrompt(true));
  pi.on('ui_prompt_end', () => manager.userPrompt(false));
  pi.on('session_before_compact', () => manager.beforeCompact());
  pi.on('session_compact', async (event, ctx) => {
    await manager.compacted(event.willRetry);
    // Compaction retries and between-tool turns do not re-enter before_agent_start.
    // Pi polls steering before their already-arranged next request. Never steer an
    // idle completed goal or an arranged wait merely to rebuild its description.
    if (event.willRetry || event.reason === 'threshold' && manager.goal?.status === 'active' && !manager.goal.waiting) {
      manager.steerInstruction(ctx);
    }
  });
  pi.on('session_compact_failed', event => manager.compactFailed(event.errorMessage));
}
