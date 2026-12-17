import type { ContextEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

export const RETRY_TRIGGER = 'pi-suite:retry-trigger';

function trigger(message: {customType: string; display: boolean; content: unknown}): boolean {
  return !message.display && (message.customType === RETRY_TRIGGER ||
    message.customType === '__retry_trigger' && message.content === 'Retrying.');
}

/** A custom turn, not a new user instruction: retain tool results and don't resume a paused Goal. */
export function registerRetryCommand(pi: ExtensionAPI, expedite: () => boolean) {
  function retry(ctx: ExtensionContext, quiet = false): boolean {
    if (!ctx.hasPendingMessages() && expedite()) return true;
    if (!ctx.isIdle() || ctx.hasPendingMessages()) {
      if (!quiet) ctx.ui.notify('A request or retry is already in progress.', 'info');
      return false;
    }
    // Native backoff can be cancelled after Pi already omitted the failure from
    // the projection. Inspect raw messages on this branch, never a cached error.
    const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'message' && entry.message.role !== 'system');
    if (last?.type !== 'message' || last.message.role !== 'assistant' ||
        (last.message.stopReason !== 'error' && last.message.stopReason !== 'aborted')) {
      if (!quiet) ctx.ui.notify('No failed or interrupted request to retry.', 'info');
      return false;
    }
    pi.sendMessage({customType: RETRY_TRIGGER, content: [], display: false, details: {targetId: last.id}}, {triggerTurn: true});
    return true;
  }
  pi.registerCommand('retry', {description: 'Retry the last failed or interrupted model request', handler: async (args, ctx) => {
    if (args.trim()) return ctx.ui.notify('Usage: /retry', 'warning');
    retry(ctx);
  }});
  // display:false only hides the UI. Filter before the first request, including
  // when replaying a branch that ends before the durable turn-end edits below.
  const clean = (messages: ContextEvent['messages']) => {
    const omit = new Set<number>();
    messages.forEach((message, i) => {
      if (message.role !== 'custom' || !trigger(message)) return;
      omit.add(i);
      if (message.customType !== RETRY_TRIGGER) return;
      for (let j = i - 1; j >= 0; --j) {
        const previous = messages[j];
        if (previous.role === 'custom') continue;
        if (previous.role === 'assistant' && (previous.stopReason === 'error' || previous.stopReason === 'aborted')) omit.add(j);
        break;
      }
    });
    return omit.size ? messages.filter((_, i) => !omit.has(i)) : messages;
  };
  pi.on('context', event => {
    const messages = clean(event.messages);
    if (messages !== event.messages) return {messages};
  });
  // Compaction bypasses context hooks and can precede the first turn after loading a branch.
  pi.on('session_before_compact', ({preparation}) => {
    preparation.messagesToSummarize = clean(preparation.messagesToSummarize);
    preparation.turnPrefixMessages = clean(preparation.turnPrefixMessages);
  });
  pi.on('turn_end', event => {
    const targets = new Set<string>();
    for (const {sourceEntry: entry, messages} of event.context.contextEntries) {
      if (!messages.length || entry.type !== 'custom_message' || !trigger(entry)) continue;
      targets.add(entry.id);
      if (entry.customType !== RETRY_TRIGGER) continue;
      const id = (entry.details as {targetId?: string} | undefined)?.targetId;
      if (!id) continue;
      const source = event.context.contextEntries.find(item => item.sourceEntry.id === id);
      if (source?.messages.some(m => m.role === 'assistant' && (m.stopReason === 'error' || m.stopReason === 'aborted'))) targets.add(id);
    }
    if (targets.size) return {entries: [...event.entries, ...Array.from(targets, targetId => ({type: 'context_edit' as const, targetId, replacement: null}))]};
  });
  return (ctx: ExtensionContext) => retry(ctx, true);
}
