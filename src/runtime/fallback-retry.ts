import { setTimeout as sleep } from 'node:timers/promises';
import { isContextOverflow, isRetryableAssistantError, retryDelayMs, type AssistantMessage } from '@earendil-works/pi-ai';
import { SettingsManager, type AgentBeforeSettleEvent, type BoundaryResult, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { ResponsesRecovery } from './responses/index.ts';

/** Pi releases the run signal before agent_before_settle. Wait at agent_end so Esc
 * can interrupt the delay, but only propose a retry after Pi has declined to continue. */
export function registerFallbackRetry(pi: ExtensionAPI, recovery?: ResponsesRecovery, handled?: (error: string) => boolean) {
  let failures = 0;
  let pending: { id: string; message: AssistantMessage } | undefined;
  const reset = () => { failures = 0; pending = undefined; };
  pi.on('agent_settled', reset);
  pi.on('turn_end', event => {
    const message = event.message;
    if (message.role !== 'assistant' || message.stopReason !== 'error') return reset();
    // Include native attempts in the backoff when the next error changes format.
    failures++;
    pending = { id: event.messageEntryId, message };
  });
  pi.on('agent_end', async (_event, ctx) => {
    const failure = pending;
    pending = undefined;
    const signal = ctx.signal;
    if (!failure || signal?.aborted || ctx.hasPendingMessages() || recovery?.hasRepair) return;
    const { message } = failure;
    if (isRetryableAssistantError(message) || isContextOverflow(message, ctx.model?.contextWindow) || handled?.(message.errorMessage ?? '')) return;
    const policy = SettingsManager.inMemory({ retry: pi.getSettings().retry }).getRetrySettings();
    if (!policy.enabled || failures > policy.maxRetries) return;
    const delay = retryDelayMs(policy, failures);
    if (ctx.hasUI) ctx.ui.setStatus('pi-suite:retry', `Retry ${failures}/${policy.maxRetries} in ${delay / 1000}s`);
    try {
      await sleep(delay, undefined, { signal });
      if (!signal?.aborted) pending = failure;
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      if (ctx.hasUI) ctx.ui.setStatus('pi-suite:retry', undefined);
    }
  });
  return (event: AgentBeforeSettleEvent): BoundaryResult | undefined => {
    if (!pending || event.outcome !== 'error' || event.continue || event.context.pendingMessages.length) return;
    const targetId = pending.id;
    const source = event.context.contextEntries.findLast(entry => entry.sourceEntry.id === targetId);
    if (!source?.messages.some(message => message.role === 'assistant' && message.stopReason === 'error')) return;
    // Keep the actual failure in history, not the model input. A continuation stays
    // in the same run, preserving Goal ownership and completed tool results.
    return { continue: true, entries: [...event.entries, { type: 'context_edit', targetId, replacement: null }] };
  };
}
