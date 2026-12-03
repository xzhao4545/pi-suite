import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { assertSessionAvailable, coordinated, SessionUse } from './occupancy.ts';
import { addPath, assistantReferences, collectReferences, references } from './sessions.ts';

const globalKey = Symbol.for('pi-suite.cleanup.handoffs');
const handoffs = ((globalThis as Record<symbol, unknown>)[globalKey] ??= new Map()) as Map<string, (() => Promise<void>)[]>;
const handoffKey = (root: string, target: string) => JSON.stringify([root, target]);
export function handoffSessionUse(use: SessionUse, target: string | undefined, retire: () => Promise<void>): void {
  if (!target) { void retire().catch(report); return; }
  const key = handoffKey(use.root, target), callbacks = handoffs.get(key) ?? [];
  callbacks.push(retire); handoffs.set(key, callbacks);
}
const report = (error: unknown) => process.emitWarning(`Cannot release cleanup occupancy: ${String(error)}`);

/** Register before binding Suite sidecars. Native Pi may have already read the JSONL. */
export async function registerSessionUse(root: string, ctx: ExtensionContext, owner?: string): Promise<SessionUse | undefined> {
  root = await realpath(resolve(root));
  if (!await coordinated(root)) return;
  const session = ctx.sessionManager, path = session.getSessionFile(), entries = session.getEntries();
  const sessionId = session.getSessionId(), reloadKey = handoffKey(root, sessionId);
  const use = await SessionUse.register(root, owner ?? sessionId, async refs => {
    if (path && !handoffs.has(reloadKey)) await assertSessionAvailable(path, entries.some(entry => entry.type === 'message'
      && (entry.message.role === 'assistant' || entry.message.role === 'user')));
    addPath(refs, session.getHeader()?.parentSession);
    for (const entry of entries) collectReferences(refs, entry, path ?? 'in-memory session');
  });
  for (const key of [reloadKey, ...path ? [handoffKey(root, path)] : []]) {
    const callbacks = handoffs.get(key);
    if (!callbacks) continue;
    handoffs.delete(key);
    for (const retire of callbacks) void retire().catch(report);
  }
  return use;
}

export function publishSessionReferences(pi: ExtensionAPI, current: () => SessionUse | undefined): void {
  pi.on('message_end', async (event, ctx) => {
    const use = current();
    if (!use || event.message.role !== 'assistant') return;
    const refs = references(); assistantReferences(refs, event.message);
    try { await use.add(refs); }
    catch (error) {
      // Pi reports hook errors but still persists the message. Remove unregistered tool
      // calls on a failed publication, so they cannot create a reference after isolation.
      ctx.ui.notify(`Cannot register session references: ${String(error)}`, 'error');
      return {message: {...event.message, content: event.message.content.filter(block => block.type !== 'toolCall')}};
    }
  });
}

/** Detached owners keep their last binding lease until their lifecycle and final writes settle. */
export async function retireSessionUse(use: SessionUse, busy: () => boolean, subscribe: (listener: () => void) => (() => void)[]): Promise<void> {
  if (!busy()) { await use.release(); return; }
  const check = () => {
    if (busy()) return;
    for (const stop of subscriptions) stop();
    void use.release().catch(report);
  };
  const subscriptions = subscribe(check);
}
