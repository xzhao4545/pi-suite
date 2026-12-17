import { isContextOverflow, isRetryableAssistantError, retryDelayMs, type AssistantMessage } from '@earendil-works/pi-ai';
import { SettingsManager, type AgentBeforeSettleEvent, type BoundaryResult, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { ResponsesRecovery } from '../responses/index.ts';

export type Backoff = { attempt: number; max: number; deadline: number };

/** Per session, including children. Count native failures against Suite's allowance;
 * Pi alone decides when its own retry counter restarts. */
export function registerRetry(pi: ExtensionAPI, enabled: boolean, recovery?: ResponsesRecovery,
  publish?: (state?: Backoff) => void) {
  let failures = 0;
  let pending: { id: string; message: AssistantMessage } | undefined;
  let waiting: PromiseWithResolvers<boolean> | undefined;
  const reset = () => { waiting?.resolve(false); failures = 0; pending = undefined; };
  pi.on('agent_settled', reset);
  pi.on('session_shutdown', reset);
  pi.on('session_tree', reset);
  pi.on('message_end', ({message}) => { if (message.role === 'user') reset(); });
  pi.on('input', (event, ctx) => {
    const delay = waiting;
    if (!delay || !event.streamingBehavior || event.source === 'extension') return;
    // Input handlers run before queue insertion and may consume the input entirely.
    setTimeout(() => { if (waiting === delay && ctx.hasPendingMessages()) delay.resolve(false); }, 0);
  });
  pi.on('turn_end', event => {
    const message = event.message;
    if (message.role !== 'assistant' || message.stopReason !== 'error') return reset();
    failures++;
    pending = { id: event.messageEntryId, message };
  });
  // Pi releases the run signal before agent_before_settle. Wait here so Esc and
  // Goal control still cancel the delay, but let the host decide continuation first.
  pi.on('agent_end', async (_event, ctx) => {
    const failure = pending;
    pending = undefined;
    const signal = ctx.signal;
    if (!enabled || !failure || signal?.aborted || ctx.hasPendingMessages() || recovery?.hasRepair) return;
    const { message } = failure;
    if (isRetryableAssistantError(message) || isContextOverflow(message, ctx.model?.contextWindow)) return;
    const policy = SettingsManager.inMemory({ retry: pi.getSettings().retry }).getRetrySettings();
    if (!policy.enabled || failures > policy.maxRetries) return;
    const delay = retryDelayMs(policy, failures), deadline = performance.now() + delay;
    const done = waiting = Promise.withResolvers<boolean>();
    const abort = () => done.resolve(false);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => done.resolve(true), delay);
    const show = (seconds: number) => ctx.ui.setStatus('pi-suite:retry', `Retry ${failures}/${policy.maxRetries} in ${seconds}s`);
    let tick: NodeJS.Timeout | undefined;
    try {
      if (publish) publish({attempt: failures, max: policy.maxRetries, deadline});
      else if (ctx.hasUI) show(delay / 1000);
      // A later async input handler may delay queue insertion past our first check.
      if (delay > 1000) tick = setInterval(() => {
        if (ctx.hasPendingMessages()) done.resolve(false);
        else if (!publish && ctx.hasUI) show(Math.max(0, Math.ceil((deadline - performance.now()) / 1000)));
      }, 1000);
      if (await done.promise && !signal?.aborted && !ctx.hasPendingMessages()) pending = failure;
    } finally {
      waiting = undefined;
      clearTimeout(timer); clearInterval(tick);
      signal?.removeEventListener('abort', abort);
      if (publish) publish();
      else if (ctx.hasUI) ctx.ui.setStatus('pi-suite:retry', undefined);
    }
  });
  return {
    expedite(): boolean {
      if (!waiting) return false;
      waiting.resolve(true);
      return true;
    },
    beforeSettle(event: AgentBeforeSettleEvent): BoundaryResult | undefined {
      if (!pending || event.outcome !== 'error' || event.continue || event.context.pendingMessages.length) return;
      const targetId = pending.id;
      const source = event.context.contextEntries.findLast(entry => entry.sourceEntry.id === targetId);
      if (!source?.messages.some(message => message.role === 'assistant' && message.stopReason === 'error')) return;
      return { continue: true, entries: [...event.entries, { type: 'context_edit', targetId, replacement: null }] };
    },
  };
}
