import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { InlineRequest } from './inline-input.ts';
import { confirmation, keyHint } from './browser-chrome.ts';
import { matchesKey, truncateToWidth, wrapTextWithAnsi, type KeyId } from '@earendil-works/pi-tui';

/**
 * Every action is reached by its own key, so the bar never holds a cursor that can
 * disagree with what Enter does. Several actions may share a key when their
 * availability is mutually exclusive (Pause/Resume, Stop subtree/Cleanup jobs).
 */
export type DetailAction = { key: KeyId; label: string; available?: () => boolean; confirm?: boolean; target?: () => string } &
  ({run: () => void; input?: never} | {input: () => InlineRequest; run?: never});

export const keyLabel = (key: KeyId): string => key === 'enter' ? 'Enter' : key;
/** Other readers keep their compact phone layout; fixed footers can opt into bounded wrapping. */
export const keyHelp = (text: string, width: number, maxRows?: number): string[] => {
  const lines = width >= 80 || maxRows !== undefined ? wrapTextWithAnsi(text, width) : [truncateToWidth(text, width)];
  return maxRows === undefined ? lines : lines.slice(0, maxRows);
};

/** Share only in-flight UI requests across readers of the same owner, never lifecycle state.
 * Closing a page unsubscribes its paint callback, not the manager operation. */
export class PendingActions {
  private pending = new Map<string, string>();
  private listeners = new Set<() => void>();
  current(id: string): string | undefined { return this.pending.get(id); }
  subscribe(refresh: () => void): () => void {
    this.listeners.add(refresh);
    return () => this.listeners.delete(refresh);
  }
  run(id: string, operation: string, action: () => Promise<unknown>, onError: ExtensionContext['ui'] | ((message: string) => void)): void {
    if (this.pending.has(id)) return;
    // Reserve before synchronous manager notifications can re-enter a shortcut.
    this.pending.set(id, operation);
    const execute = async () => {
      try { await action(); } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (typeof onError === 'function') onError(message);
        else onError.notify(message, 'error');
      } finally {
        this.pending.delete(id);
        for (const refresh of this.listeners) refresh();
      }
    };
    void execute();
    for (const refresh of this.listeners) refresh();
  }
}
const owners = new WeakMap<object, PendingActions>();
export function pendingActions(owner: object): PendingActions {
  let actions = owners.get(owner);
  if (!actions) { actions = new PendingActions(); owners.set(owner, actions); }
  return actions;
}

/** Detail and browser frames share availability and two-step confirmation. */
export class ActionBar {
  private armed?: {key: KeyId; label: string; target?: string};
  constructor(private source: () => DetailAction[], private compose: (request: InlineRequest) => void) {}
  disarm(): void { this.armed = undefined; }
  available(): DetailAction[] {
    const actions = this.source().filter(action => action.available?.() !== false), armed = this.armed;
    if (armed && !actions.some(action => action.label === armed.label && action.key === armed.key && action.target?.() === armed.target)) this.disarm();
    return actions;
  }
  /** One confirmation wording for every destructive key keeps the prompt in the UI's language. */
  hint(theme?: Theme): string | undefined {
    if (this.armed) this.available();
    return this.armed && confirmation(keyLabel(this.armed.key), this.armed.label.toLowerCase(), theme);
  }
  render(theme?: Theme, exclude: readonly KeyId[] = []): string {
    return this.available().filter(action => !exclude.includes(action.key)).map(action => keyHint(keyLabel(action.key), action.label.toLowerCase(), theme)).join(' · ');
  }
  /** Any other key cancels a pending confirmation, so a stray second press cannot act on new state. */
  handleInput(data: string): boolean {
    const action = this.available().find(action => matchesKey(data, action.key));
    const previous = this.armed; this.armed = undefined;
    if (!action) return false;
    // A transcript may follow a successor between presses without changing its label.
    if (action.confirm && (previous?.key !== action.key || previous.label !== action.label)) {
      this.armed = {key: action.key, label: action.label, target: action.target?.()};
    } else if (action.input) this.compose(action.input());
    else action.run();
    return true;
  }
}
