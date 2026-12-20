import type { AgentBeforeSettleEvent, BeforeAgentStartEventResult, BoundaryResult, ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { TextContent } from "@earendil-works/pi-ai";
import type { AgentQuestion } from '../ask/exchange.ts';
import type { SessionBinding } from "./binding.ts";

// Jobs, agents, workflows and Goal share this delivery path; UI readers never send follow-ups.
type Source = "event" | "goal-continuation" | "reminder";
/** Display only; content remains the model-facing notification protocol. */
export type NotificationView = { title: string; state?: string; meta?: string[]; body?: string; question?: AgentQuestion };
type Pending = { deferred?: boolean; text: string; source: Source; delivered?: () => void; view?: NotificationView };
type Segment = { requestId: string; source: Source; view?: NotificationView; hidden?: boolean };
const AWAIT_USER = 'pi-suite:await-user';
export type NotificationDetails = { notificationVersion: 1; segments: Segment[] };
// The producers reserve bare job IDs for results; monitor/update digests have a suffix.
// Agent and workflow results carry an explicit suffix, unlike questions or schedule failures.
const isResult = (id: string): boolean => /^job:[^:]+$|^(agent|workflow):.+:result$/.test(id);
// Direct child questions can wake a parent even when ordinary results must wait.
export const isQuestion = (requestId: string): boolean => requestId.startsWith("agent:") && requestId.endsWith(":ask");
export class Notifications {
  private pending = new Map<string, Map<string, Pending>>();
  private blockers = new Set<symbol>();
  private admission: (requestIds: string[], settling: boolean) => boolean = () => true;
  private idleTimer?: NodeJS.Timeout;
  private deliveries = 0;
  private awaitingUser = false;
  constructor(private pi: ExtensionAPI, private binding: SessionBinding, private resultsChanged?: () => void) {}
  get deliverySequence(): number { return this.deliveries; }
  // Read the active queue, not a second unread list that could outlive a branch switch.
  get pendingResults(): number {
    const active = this.binding.current;
    const messages = active && this.pending.get(active.sessionId);
    let count = 0;
    if (messages) for (const id of messages.keys()) if (isResult(id)) ++count;
    return count;
  }

  bind(ctx: ExtensionContext): void {
    // Only the latest marker or user message can change the branch's wait state.
    const last = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === AWAIT_USER ||
      entry.type === 'message' && entry.message.role === 'user');
    this.awaitingUser = last?.type === 'custom' && (last.data as { waiting: boolean }).waiting;
  }

  setAwaitingUser(waiting: boolean): void {
    if (this.awaitingUser === waiting) return;
    this.awaitingUser = waiting;
    // An explicit command has no user message in history to supersede the stop marker.
    this.pi.appendEntry(AWAIT_USER, { waiting });
  }

  // Goal checks request IDs so a queued child question can be distinguished from a result.
  setAdmission(admission: (requestIds: string[], settling: boolean) => boolean): void { this.admission = admission; }
  private admitted(sessionId: string, settling = false): boolean {
    const messages = this.pending.get(sessionId);
    if (!messages?.size) return false;
    const ids = [...messages.keys()];
    return (!this.awaitingUser || ids.some(isQuestion)) && this.admission(ids, settling);
  }

  cancel(sessionId: string, id: string): void {
    if (this.pending.get(sessionId)?.delete(id) && isResult(id)) this.resultsChanged?.();
  }
  has(sessionId: string, id: string): boolean { return this.pending.get(sessionId)?.has(id) ?? false; }
  detach(): void { clearTimeout(this.idleTimer); this.idleTimer = undefined; }

  hold(): () => void {
    const token = Symbol();
    this.blockers.add(token);
    return () => { this.blockers.delete(token); this.flush(); };
  }

  /** delivered runs once the message has left the queue; a later enqueue under the same ID replaces it. */
  enqueue(sessionId: string, id: string, text: string, delivered?: () => void, source: Source = "event", view?: NotificationView): void {
    let messages = this.pending.get(sessionId);
    if (!messages) this.pending.set(sessionId, messages = new Map());
    messages.set(id, { text, delivered, source, view });
    if (isResult(id)) this.resultsChanged?.();
    this.flush();
  }
  private take(sessionId: string, inRun: boolean): { content: TextContent[]; details: NotificationDetails } {
    const messages = this.pending.get(sessionId)!;
    this.pending.delete(sessionId);
    if ([...messages.keys()].some(isResult)) this.resultsChanged?.();
    for (const message of messages.values()) message.delivered?.();
    // Details align with the model-facing content blocks; display never changes delivery.
    const events = [...messages].filter(([, message]) => message.source !== 'goal-continuation');
    // A real result/question already supplies the wake text. Goal still receives its
    // exactly-once delivery callback, without a redundant independent control block.
    const visible = events.length ? events : [...messages];
    // Persist segment visibility so a result doesn't reveal quiet updates in a mixed batch or on replay.
    const segments = visible.map(([requestId, { source, view }]) => {
      const hidden = inRun && !isResult(requestId) && !view?.question && !['failed', 'timed_out', 'stopped', 'limited', 'killed'].includes(view?.state ?? '');
      return { requestId, source, ...(view && { view }), ...(hidden && { hidden }) };
    });
    return { content: visible.map(([, message]) => ({ type: "text", text: message.text })), details: { notificationVersion: 1, segments } };
  }

  private takeNotice(sessionId: string, inRun = false) {
    const message = this.take(sessionId, inRun);
    ++this.deliveries;
    return { customType: 'pi-suite:notification', ...message,
      display: message.details.segments.some(({ source, hidden }) => source === 'event' && !hidden) };
  }

  userMessage(): void {
    // The user entry itself supersedes the stop marker in persisted history.
    this.awaitingUser = false;
  }

  beforeStart(userInput: boolean): BeforeAgentStartEventResult | undefined {
    const active = this.binding.current;
    if (!active || !userInput) return;
    this.userMessage();
    // Pi is already starting the user's run. Return the batch instead of scheduling another.
    if (!this.blockers.size && this.admitted(active.sessionId)) return { message: this.takeNotice(active.sessionId) };
  }

  // Turn-end reminders are appended to history without scheduling a turn.
  reminder(requestId: string, text: string) {
    return { type: 'custom_message' as const, customType: 'pi-suite:notification', display: false,
      content: [{ type: 'text' as const, text }],
      details: { notificationVersion: 1, segments: [{ requestId, source: 'reminder' }] } satisfies NotificationDetails };
  }

  registerTurnDelivery(independentWake = () => false): void {
    let failed = false;
    this.pi.on('agent_start', () => { failed = false; });
    this.pi.on('agent_settled', event => {
      const active = this.binding.current;
      if (!active || !failed || event.aborted || independentWake()) return;
      // Don't let an accumulated batch restart an exhausted request. A fresh
      // event can still wake the session and take the entire batch with it.
      this.pending.get(active.sessionId)?.forEach(message => { message.deferred = true; });
    });
    // Pi omits terminate from persisted tool results. If every call terminated (e.g.
    // goal_wait), there is no natural next request; leave delivery to settlement.
    const terminating = new Set<string>();
    this.pi.on('turn_start', () => { terminating.clear(); });
    this.pi.on('tool_execution_end', event => {
      if (event.result?.terminate === true) terminating.add(event.toolCallId);
    });
    this.pi.on('turn_end', (event, ctx) => {
      failed = event.outcome === 'error';
      const nextRequest = event.continue || ctx.hasPendingMessages() || event.toolResults.some(result => !terminating.has(result.toolCallId));
      if (ctx.signal?.aborted || !nextRequest) return;
      return this.atBoundary(event);
    });
  }

  beforeSettle(event: AgentBeforeSettleEvent, retrying = false): BoundaryResult | undefined {
    if (!retrying && (event.continue || event.context.pendingMessages.length)) return;
    return this.atBoundary(event, retrying);
  }

  private atBoundary(event: TurnEndEvent | AgentBeforeSettleEvent, retrying = false): BoundaryResult | undefined {
    const active = this.binding.current;
    if (!active || this.blockers.size || (!retrying && event.outcome !== 'completed') || !this.admitted(active.sessionId, true)) return;
    // A Goal continuation needs its own settlement and permission checks. Never
    // acknowledge one just because another tool is about to run.
    const settling = event.type === 'agent_before_settle';
    if ((!settling || retrying) && [...this.pending.get(active.sessionId)!.values()].some(item => item.source === 'goal-continuation')) return;
    return { entries: [...event.entries, { type: 'custom_message', ...this.takeNotice(active.sessionId, true) }],
      ...(settling && { continue: true }) };
  }

  afterHostOperation(): void {
    this.detach();
    const captured = this.binding.current;
    if (!captured || !this.pending.get(captured.sessionId)?.size) return;
    // Pi 1.5.0 emits session_compact/session_tree before clearing their busy flags,
    // without public extension end callbacks. Only these operations need an idle check.
    const check = () => {
      if (!this.binding.isCurrent(captured)) return;
      if (captured.ctx.isIdle()) { this.idleTimer = undefined; this.flush(); }
      else this.idleTimer = setTimeout(check, 25);
    };
    this.idleTimer = setTimeout(check, 0);
  }

  flush(): void {
    const active = this.binding.current;
    if (!active || this.blockers.size || !active.ctx.isIdle() || active.ctx.hasPendingMessages()) return;
    if (!this.admitted(active.sessionId) || ![...this.pending.get(active.sessionId)!.values()].some(item => !item.deferred)) return;
    this.pi.sendMessage(this.takeNotice(active.sessionId), { triggerTurn: true, deliverAs: "followUp" });
  }
}
