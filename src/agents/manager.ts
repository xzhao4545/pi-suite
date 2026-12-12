// Two-pool charging/FIFO and run lifecycle adapted from @tintinweb/pi-subagents 0.23.0 src/agent-manager.ts (MIT).
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { SuiteConfig } from '../runtime/config.ts';
import type { StopOutcome } from '../runtime/tools.ts';
import { requireGeneration } from '../tasks/types.ts';
import { ToolError } from '../runtime/errors.ts';
import { branchIds } from '../runtime/branch.ts';
import { resolveType } from './catalog.ts';
import { launchSettings, parentModelRuntime, resolveSettings } from './models.ts';
import { hydrate, transcript } from './records.ts';
import { compareRunRecency } from './run-groups.ts';
import { ModelRequestError, retryable } from './retry.ts';
import { AgentHistory } from './history.ts';
import { answerParent } from './questions.ts';
import { closeAgent } from './session.ts';
import { buildParentContext } from './resources/context.ts';
import { captureParent } from './parent.ts';
import { assignHandle, handleBase } from './mentions/grammar.ts';
import { active, isTopLevelAgent, recordWorkspace, visibleAgent, type AgentEventKind, type AgentRecord, type Execution, type ParentScope, type Pool, type StartAgent, type StartOptions } from './types.ts';

const allocate = (prefix: string) => `${prefix}_${randomBytes(4).toString('hex')}`;
export class AgentManager {
  readonly runs = new Map<string, Execution>();
  private histories = new Map<string, {record: AgentRecord; updatedAt: number}>();
  private history = new AgentHistory();
  private queue: Execution[] = [];
  private counts = { background: 0, foreground: 0 };
  private limits = { background: 10, foreground: 0 };
  private closing = false;
  private listeners = new Set<() => void>();
  private outputListeners = new Set<(runId: string) => void>();
  private eventListeners = new Set<(kind: AgentEventKind, run: Execution, details: Record<string, unknown>) => void>();
  private closedRuns = new Set<string>();
  private stops = new Map<string, {owner: string; operation: Promise<StopOutcome>}>();
  private taskAdmissions = new Set<{ownerSessionId: string}>();
  private retained = new Map<string, number>();
  private cleanupTimer?: NodeJS.Timeout;
  constructor(private execute: (run: Execution) => Promise<void>, private stopJobs: (ids: string[]) => Promise<StopOutcome['affected']>) {}
  get closed(): boolean { return this.closing; }
  /** Replacing the owner drops in-memory executions: keep it while any run, question or unread result depends on it. */
  busy(): boolean {
    if (this.stops.size) return true;
    for (const run of this.runs.values()) if (!run.settled || run.question && !run.question.seen || this.resultPending(run)) return true;
    return false;
  }
  cleanupOwners(): Set<string> {
    const ids = new Set([...this.stops.values()].map(stop => stop.owner));
    for (const admission of this.taskAdmissions) ids.add(admission.ownerSessionId);
    for (const run of this.runs.values()) if (!run.settled) ids.add(run.record.ownerSessionId);
    return ids;
  }
  private resultPending(run: Execution): boolean {
    const parent = run.record.parentRunId ? this.runs.get(run.record.parentRunId) : undefined;
    // The workflow host consumes its own results; only a live nested parent can receive notices.
    return !run.consumed && Boolean(run.record.background || run.notifyResult)
      && (run.record.parentRunId ? Boolean(parent && !parent.settled) : !run.record.workflowId);
  }
  configure(config: SuiteConfig): void {
    this.limits = { background: config.agents.maxConcurrent, foreground: config.agents.maxConcurrentForeground };
    this.drain();
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  changed = (): void => { for (const listener of [...this.listeners]) listener(); };
  /** Partial output changes readers, not persistence, notifications or wait conditions. */
  subscribeOutput(listener: (runId: string) => void): () => void {
    this.outputListeners.add(listener); return () => this.outputListeners.delete(listener);
  }
  outputChanged(runId: string): void { for (const listener of this.outputListeners) listener(runId); }
  subscribeEvents(listener: (kind: AgentEventKind, run: Execution, details: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener); return () => this.eventListeners.delete(listener);
  }
  event(kind: AgentEventKind, run: Execution, details: Record<string, unknown> = {}): void {
    if (kind === 'started') run.startup?.resolve(undefined);
    for (const listener of [...this.eventListeners]) listener(kind, run, details);
  }
  async awaitStartup(run: Execution): Promise<void> {
    // A queued spawn returns its ID without waiting for a pool slot, as upstream does.
    const error = await run.startup?.promise;
    if (error !== undefined) throw new Error(error);
  }
  restore(records: AgentRecord[]): void {
    for (const record of records) if (!this.runs.has(record.runId)) this.histories.set(record.runId, {record: hydrate(record), updatedAt: Date.now()});
  }
  async discover(scope: ParentScope, config: SuiteConfig, signal?: AbortSignal): Promise<void> {
    const candidates = await this.history.scan(scope, config, signal);
    for (const candidate of candidates) {
      if (this.runs.has(candidate.record.runId)) continue;
      const old = this.histories.get(candidate.record.runId);
      if (!old || candidate.updatedAt > old.updatedAt) this.histories.set(candidate.record.runId, candidate);
    }
  }
  async lookup(id: string, scope: ParentScope, config: SuiteConfig, runId?: string, signal?: AbortSignal) {
    if (!this.records().some(record => record.id === id && (!runId || record.runId === runId))) await this.discover(scope, config, signal);
    const found = this.get(id, runId);
    if (recordWorkspace(found.record) !== (scope.run?.configCwd ?? scope.ctx.cwd)) throw new ToolError('NOT_FOUND', `No workspace agent ${id}. Use agent_list with scope:"workspace" and state:"all" to find an agent in this workspace.`, id);
    return found;
  }
  /** Readers and workflow continuations keep their in-memory SDK tree until they close. */
  retain(runId: string): () => void {
    this.retained.set(runId, (this.retained.get(runId) ?? 0) + 1);
    return () => {
      const remaining = this.retained.get(runId)! - 1;
      if (remaining) this.retained.set(runId, remaining);
      else this.retained.delete(runId);
    };
  }
  /** Adapt upstream's ten-minute sweep to the existing history and notification owners. */
  sweep(now = Date.now()): void {
    let changed = false;
    for (const [runId, run] of this.runs) {
      if (!run.settled || this.retained.has(runId) || Date.parse(run.record.endedAt!) >= now - 10 * 60_000) continue;
      if (this.resultPending(run)) continue;
      this.histories.set(runId, {record: this.view(run), updatedAt: Date.now()});
      this.runs.delete(runId); this.closedRuns.delete(runId); changed = true;
    }
    if (!this.runs.size) { clearInterval(this.cleanupTimer); this.cleanupTimer = undefined; }
    if (changed) this.changed();
  }
  records(): AgentRecord[] {
    const records: AgentRecord[] = [];
    for (const {record} of this.histories.values()) records.push(record);
    for (const run of this.runs.values()) records.push(this.view(run));
    return records;
  }
  view(run: Execution): AgentRecord {
    const state = !run.settled && !active(run.record.state) ? run.controller.signal.aborted ? 'stopping' : 'running' : run.record.state;
    return { ...run.record, state, elapsedMs: run.startedMonotonic !== undefined && !run.settled
      ? Math.round(performance.now() - run.startedMonotonic) : run.record.elapsedMs };
  }
  get(id: string, runId?: string): { record: AgentRecord; run?: Execution } {
    const run = runId === undefined ? undefined : this.runs.get(runId);
    let record = run?.record ?? (runId === undefined ? undefined : this.histories.get(runId)?.record);
    if (runId === undefined) {
      const consider = (candidate: AgentRecord) => {
        if (candidate.id === id && (!record || compareRunRecency(candidate, record) < 0)) record = candidate;
      };
      for (const history of this.histories.values()) consider(history.record);
      for (const item of this.runs.values()) consider(item.record);
    }
    if (!record || record.id !== id) throw new ToolError('NOT_FOUND', `No agent ${id}${runId ? ` run ${runId}` : ''}; discover with agent_list({"scope":"workspace","state":"all"})`, id);
    const execution = run ?? this.runs.get(record.runId);
    return { record: execution ? this.view(execution) : record, run: execution };
  }
  isStopping(id: string): boolean {
    // A stop may still own job cleanup after the run itself has settled.
    for (const key of this.stops.keys()) if (key.startsWith(`${id}:`)) return true;
    return false;
  }
  visible(record: AgentRecord, scope: ParentScope): boolean {
    return visibleAgent(record, scope);
  }
  /** Workflow children report questions to their real parent without exposing ordinary steering. */
  questionVisible(record: AgentRecord, scope: ParentScope): boolean {
    return this.visible(record, scope) || !scope.run && record.workflowId !== undefined
      && record.parentAgentId === undefined && record.ownerSessionId === scope.ctx.sessionManager.getSessionId()
      && (record.anchorEntryId === null || branchIds(scope.ctx.sessionManager).has(record.anchorEntryId));
  }
  async start(request: StartAgent, scope: ParentScope, config: SuiteConfig, previous?: AgentRecord,
    options: StartOptions = {}, continuation?: Execution): Promise<Execution> {
    // Nested admission must use the child's own list. A facade without task tools may
    // carry an ancestor store; that must never turn into permission to delegate its tasks.
    scope = captureParent({ ...scope, taskStore: scope.run ? scope.run.taskStore : scope.taskStore });
    options.signal?.throwIfAborted();
    if (this.closing || scope.run && (!active(scope.run.record.state) || this.closedRuns.has(scope.run.record.runId))) {
      throw new ToolError('NOT_RUNNING', 'Parent run has ended or is stopping. Ask its parent to start a new agent.');
    }
    const configCwd = scope.run?.configCwd ?? scope.ctx.cwd;
    // A target-directory child reports its tools' cwd as untrusted. Carry the opened
    // project's distinct trust with its config root through every nested generation.
    const configTrusted = scope.run?.configTrusted ?? scope.ctx.isProjectTrusted();
    const type = continuation?.type ?? resolveType(configCwd, previous?.type ?? request.type ?? 'general-purpose', {
      trusted: configTrusted, packageGate: config.agents.packageAgents, typeSettings: config.agents.types });
    if (scope.run) {
      if (scope.run.isolated) throw new ToolError('AGENT_TYPE', 'An isolated child cannot start nested agents. Ask your parent to start another agent if needed.');
      const allowed = scope.run.type.allowedSubagents;
      if (!allowed || allowed !== 'all' && !allowed.includes(type.name)) throw new ToolError('AGENT_TYPE', `${scope.run.record.type} cannot start ${type.name}. Choose a type listed in allowed_subagents, or ask your parent to start it.`);
      if (scope.run.record.ancestors.length + 1 >= config.agents.maxDepth) throw new ToolError('AGENT_DEPTH', 'agents.maxDepth reached. Ask your parent to delegate from a higher level.');
    }
    // Validate before task I/O or allocating a run. The runner also guards its
    // SDK boundary because reload can retain managers from before this admission check.
    parentModelRuntime(scope.ctx);
    const settings = continuation ? { model: continuation.model, modelSource: continuation.record.modelSource,
      thinking: continuation.record.thinking, thinkingSource: continuation.record.thinkingSource }
      : resolveSettings(scope.ctx, type, request, config, previous?.individual, previous && launchSettings(previous));
    const taskStore = scope.taskStore, taskId = previous?.taskId ?? request.taskId;
    // A resumed run keeps its original task generation, even when the numeric ID was reused.
    const taskGeneration = previous?.taskId ? previous.taskGeneration : request.taskGeneration;
    if (taskId) {
      requireGeneration(taskGeneration);
      if (!taskStore) throw new ToolError('TASK_SCOPE', 'The direct parent has no task list. Omit taskId or enable the tasks module in the parent.');
      const admission = {ownerSessionId: scope.owner!.ownerSessionId};
      this.taskAdmissions.add(admission);
      try {
        const task = (await taskStore.snapshot(taskGeneration)).tasks.find(task => task.id === taskId);
        if (!task?.parentId) throw new ToolError('NOT_FOUND', `No child task ${taskId} in the parent's current list. Use task_list to find a child task ID and its generation.`);
      } finally { this.taskAdmissions.delete(admission); }
    }
    // Recheck after task I/O: stop closes subtree admission before awaiting any abort/job cleanup.
    options.signal?.throwIfAborted();
    if (this.closing || scope.run && (!active(scope.run.record.state) || this.closedRuns.has(scope.run.record.runId))) throw new ToolError('NOT_RUNNING', 'Parent run is stopping or has ended. Ask its parent to start a new agent.');
    const id = previous?.id ?? allocate('agent');
    // A settled child can still have leftover jobs being cleaned up by its stop operation.
    if (this.isStopping(id)) throw new ToolError('ALREADY_RUNNING', `${id} is still stopping or cleaning up. Wait for agent_stop to finish before retrying.`, id);
    if ([...this.runs.values()].some(run => run.record.id === id && !run.settled)) throw new ToolError('ALREADY_RUNNING', `${id} already has an active or finalizing run. Wait for it to finish before resuming.`, id);
    const run = this.createRun(id, request, scope, config, options, type, settings, previous, continuation);
    const { record } = run;
    this.enqueue(run);
    try { options.onSpawned?.(id); }
    catch (error) { await this.stop(id, record.runId); throw error; }
    this.bindAbort(run);
    this.configure(config); this.changed();
    if (record.state === 'queued') {
      try { options.onQueued?.(id, this.queue.filter(item => item.record.background === record.background).indexOf(run)); }
      catch (error) { await this.stop(id, record.runId); throw error; }
    }
    if (taskId && taskStore) {
      try { await taskStore.link(taskId, { agentId: id }, taskGeneration!); }
      catch (error) { throw new ToolError('TASK_LINK_FAILED', `Agent ${id} started, but linking task ${taskId} failed: ${String(error)}. Check the task before retrying the link; do not start another agent.`, id); }
    }
    return run;
  }
  private createRun(id: string, request: StartAgent, scope: ParentScope, config: SuiteConfig, options: StartOptions,
    type: Execution['type'], settings: Pick<Execution, 'model'> & Pick<AgentRecord, 'modelSource' | 'thinking' | 'thinkingSource'>,
    previous?: AgentRecord, continuation?: Execution): Execution {
    const configCwd = scope.run?.configCwd ?? scope.ctx.cwd, configTrusted = scope.run?.configTrusted ?? scope.ctx.isProjectTrusted();
    const taskId = previous?.taskId ?? request.taskId, taskGeneration = previous?.taskId ? previous.taskGeneration : request.taskGeneration;
    // Handles and user aliases share a namespace across this owner's runs. Persisting them
    // keeps a completed/resumed agent addressable without renumbering after reload or /tree.
    const taken = new Set(this.records().filter(record => record.ownerSessionId === scope.owner!.ownerSessionId && record.id !== id)
      .flatMap(record => [record.handle, record.alias].filter((name): name is string => name !== undefined)));
    const workflowId = scope.run?.record.workflowId ?? options.workflowId;
    const handle = scope.run || workflowId ? undefined : previous?.handle ?? assignHandle(handleBase(type.name), taken);
    if (handle) taken.add(handle);
    const alias = scope.run || workflowId ? undefined : previous?.alias ?? (request.name ? assignHandle(handleBase(request.name), taken) : undefined);
    // A timer has no foreground caller or launch-time conversation; provenance selects
    // background delivery and suppresses inherited text without changing the type definition.
    const record: AgentRecord = { version: 1, id, runId: allocate('run'), type: type.name, name: request.name ?? previous?.name ?? type.displayName ?? type.name, handle, alias,
      prompt: request.prompt, cwd: options.cwd ?? previous?.cwd ?? scope.ctx.cwd, configCwd, ...scope.owner!,
      parentAgentId: scope.run?.record.id, parentRunId: scope.run?.record.runId,
      ancestors: scope.run ? [...scope.run.record.ancestors, scope.run.record.runId] : [],
      background: options.scheduleId ? true : type.runInBackground ?? request.background ?? true, scheduleId: options.scheduleId, workflowId, description: options.description, state: 'queued', createdAt: new Date(Math.max(Date.now(), previous ? Date.parse(previous.createdAt) + 1 : 0)).toISOString(),
      model: `${settings.model.provider}/${settings.model.id}`, modelSource: settings.modelSource,
      thinking: settings.thinking, thinkingSource: settings.thinkingSource,
      persisted: previous?.persisted ?? type.persistSession ?? (!scope.run && config.agents.persistSessions), sessionFile: previous?.sessionFile,
      taskId, taskGeneration, individual: previous?.individual, toolUses: 0, turns: 0 };
    // Store the exact selected identity, not the caller's potentially fuzzy model name.
    record.launch = previous ? launchSettings(previous) : { model: request.model !== undefined ? record.model : undefined, thinking: request.thinking };
    if (previous && !continuation && (request.model !== undefined || request.thinking !== undefined)) {
      record.individual = { model: request.model !== undefined ? record.model : previous.individual?.model,
        thinking: request.thinking ?? previous.individual?.thinking };
    }
    if (previous?.model === record.model) record.contextUsage = previous.contextUsage;
    const run: Execution = { record, type, model: settings.model, parent: scope, controller: new AbortController(),
      done: Promise.withResolvers(), pendingMessages: [], consumed: false, notifyResult: options.detached, maxTurns: type.maxTurns ?? request.maxTurns, request, config,
      isolated: type.isolated ?? request.isolated, bypassQueue: options.bypassQueue, configCwd, configTrusted, options,
      resumeLeafId: previous?.endLeafId ?? undefined,
      inheritedContext: !previous && !options.scheduleId && (type.inheritContext ?? request.inheritContext) ? buildParentContext(scope.ctx) : undefined };
    // Preserve a non-persisted transcript for same-process resume using the SDK's session tree.
    if (previous && !previous.sessionFile) {
      const prior = continuation ?? this.runs.get(previous.runId);
      run.entries = transcript(previous, prior);
      run.sessionManager = prior?.sessionManager;
    }
    return run;
  }
  private enqueue(run: Execution): void {
    this.runs.set(run.record.runId, run); this.queue.push(run);
    this.cleanupTimer ??= setInterval(() => this.sweep(), 60_000).unref();
    this.event('created', run);
  }
  private bindAbort(run: Execution): void {
    const { signal } = run.options;
    if (!signal || run.settled) return;
    const abort = () => { void this.stop(run.record.id, run.record.runId); };
    signal.addEventListener('abort', abort, { once: true });
    run.detachAbort = () => signal.removeEventListener('abort', abort);
    if (signal.aborted) abort();
  }
  /** Workflow continuation keeps its launch contract while using the SDK's existing session tree. */
  resume(run: Execution, prompt: string, signal: AbortSignal, onSpawned?: (id: string) => void): Promise<Execution> {
    if (!run.settled) throw new ToolError('ALREADY_RUNNING', `${run.record.id} is still finishing. Wait for this run to finish before resuming.`, run.record.id);
    if (!run.sessionManager && !run.record.sessionFile) throw new ToolError('HISTORY_READ_ONLY', 'No workflow child session to continue. Start a new workflow child.', run.record.id);
    return this.start({ ...run.request, prompt }, run.parent, run.config, run.record, { ...run.options, signal, onSpawned }, run);
  }
  /** Only an actual waiting caller can release a foreground run; RPC and resumed runs cannot. */
  canSendToBackground(id: string, runId?: string): boolean {
    const { record, run } = this.get(id, runId);
    return Boolean(run?.foreground && !run.settled && isTopLevelAgent(record) && !record.background
      && active(run.record.state) && !['queued', 'stopping'].includes(run.record.state));
  }
  /** Adapt upstream's one-way handoff, including pool charging and caller wake-up. */
  sendToBackground(id: string, runId?: string): boolean {
    if (!this.canSendToBackground(id, runId)) return false;
    const run = this.get(id, runId).run!;
    if (run.chargedPool) {
      this.counts[run.chargedPool]--; run.chargedPool = 'background'; this.counts.background++;
    }
    run.record.background = true; run.consumed = false;
    run.foreground!.resolve(undefined);
    this.changed(); this.drain(); return true;
  }
  private room(pool: Pool): boolean { return !this.limits[pool] || this.counts[pool] < this.limits[pool]; }
  private pool(run: Execution): Pool | undefined {
    if (!isTopLevelAgent(run.record) || run.options.detached && !run.record.background) return;
    return run.record.background ? 'background' : 'foreground';
  }
  private drain(): void {
    if (this.closing) return;
    for (;;) {
      // Choose the earliest runnable item for its own pool; a saturated foreground head must
      // not block background work. Nested children are uncharged to avoid parent/child deadlock.
      // Timed dispatches bypass saturation but still charge their ordinary pool below.
      const index = this.queue.findIndex(run => {
        if (run.retry?.timer) return false;
        const pool = this.pool(run);
        return pool === undefined || run.bypassQueue || this.room(pool);
      });
      if (index < 0) return;
      const [run] = this.queue.splice(index, 1);
      run.record.state = 'starting'; run.record.startedAt = new Date().toISOString(); run.startedMonotonic = performance.now();
      run.startup = Promise.withResolvers();
      run.chargedPool = this.pool(run);
      if (run.chargedPool) this.counts[run.chargedPool]++;
      void this.launch(run);
    }
  }
  private canAutoResume(run: Execution): boolean {
    const parent = run.parent.run;
    return !run.record.workflowId && !run.controller.signal.aborted && !run.terminated && !run.options.signal?.aborted
      && !this.closing && !this.isStopping(run.record.id)
      && (!parent || active(parent.record.state) && !this.closedRuns.has(parent.record.runId));
  }
  private queueAutoResume(run: Execution, error: ModelRequestError, attempt: number): void {
    const { record, parent, config, type, model } = run;
    const { maxRetries, baseDelayMs, maxAgentDelayMs } = error.retry;
    const prompt = `The previous request failed with a network or upstream error: ${error.requestError}. Continue the same task from where you stopped. Do not repeat completed steps.`;
    // The scope, model and task assignment were already admitted. Reusing them avoids I/O
    // between the failed run settling and its replacement becoming the latest active run.
    const next = this.createRun(record.id, { ...run.request, prompt }, parent, config,
      { ...run.options, onSpawned: undefined, onQueued: undefined }, type,
      { model, modelSource: record.modelSource, thinking: record.thinking, thinkingSource: record.thinkingSource }, record, run);
    next.record.background = record.background; next.notifyResult = run.notifyResult;
    next.foreground = run.foreground; next.pendingMessages = run.pendingMessages.splice(0);
    next.autoResumes = attempt;
    const retry: NonNullable<Execution['retry']> = { attempt, max: maxRetries };
    const deadline = performance.now() + Math.min(baseDelayMs * 2 ** (attempt - 1), maxAgentDelayMs);
    const arm = () => {
      // Node clamps delays above 2^31-1 to 1ms; keep waiting toward the same deadline.
      retry.timer = setTimeout(() => {
        if (performance.now() < deadline) arm();
        else { retry.timer = undefined; this.drain(); }
      }, Math.min(2_147_483_647, Math.ceil(deadline - performance.now()))).unref();
    };
    next.retry = retry; arm();
    run.replacement = next; run.consumed = true;
    this.enqueue(next); this.bindAbort(next);
  }
  private async launch(run: Execution): Promise<void> {
    let modelError: ModelRequestError | undefined;
    try {
      await this.execute(run);
      if (run.record.state !== 'limited') run.record.state = run.controller.signal.aborted || run.terminated ? 'stopped' : 'completed';
    } catch (error) {
      run.record.error = error instanceof Error ? error.message : String(error);
      if (run.record.state !== 'limited') run.record.state = run.controller.signal.aborted ? 'stopped' : 'failed';
      if (error instanceof ModelRequestError && retryable(error)) modelError = error;
    } finally {
      // A settled direct parent cannot leave hidden nested sessions burning tokens.
      this.closedRuns.add(run.record.runId);
      try {
        // A naturally completed child may still be finalizing its own descendants/session.
        // Join that work without turning its completed result or leftover jobs into a stop.
        const cleanup: Promise<unknown>[] = [...this.runs.values()].filter(child => child.record.parentRunId === run.record.runId && !child.settled)
          .map(child => active(child.record.state) ? this.stop(child.record.id, child.record.runId) : child.done.promise);
        if (run.controller.signal.aborted || run.terminated) cleanup.push(this.stopJobs([run.record.runId]));
        // A failed child cleanup must not bypass other children or the parent's own jobs.
        const outcomes = await Promise.allSettled(cleanup), failed = outcomes.find(outcome => outcome.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      } catch (error) {
        modelError = undefined;
        run.record.error = [run.record.error, `Execution cleanup failed: ${String(error)}`].filter(Boolean).join('; '); run.record.state = 'failed';
      }
      const attempt = (run.autoResumes ?? 0) + 1;
      if (modelError && run.record.state === 'failed' && this.canAutoResume(run) && attempt > modelError.retry.maxRetries && run.autoResumes) {
        run.record.error += ` · gave up after ${run.autoResumes} automatic resumes`;
      }
      run.record.endedAt = new Date().toISOString(); run.record.elapsedMs = Math.round(performance.now() - run.startedMonotonic!);
      try { await closeAgent(run); }
      catch (error) {
        modelError = undefined;
        run.record.error = [run.record.error, `Session finalization failed: ${String(error)}`].filter(Boolean).join('; '); run.record.state = 'failed';
      }
      if (run.chargedPool) this.counts[run.chargedPool]--;
      run.settled = true; run.detachAbort?.();
      // Publish the replacement before done/events/changed can wake the parent or wait.
      if (modelError && run.record.state === 'failed' && attempt <= modelError.retry.maxRetries && this.canAutoResume(run)) {
        this.queueAutoResume(run, modelError, attempt);
      }
      run.autoResumes = undefined;
      run.startup?.resolve(run.record.error ?? 'Agent stopped before startup. Start it again if the task is still needed.');
      run.done.resolve(this.view(run));
      // Synchronous completion consumers must run before changed() schedules a parent wake.
      if (!run.replacement) this.event(['failed', 'stopped', 'limited'].includes(run.record.state) ? 'failed' : 'completed', run);
      this.changed(); this.drain();
    }
  }
  async send(id: string, message: string, scope: ParentScope, config: SuiteConfig, settings: Pick<StartAgent, 'model' | 'thinking'> = {}) {
    const { record, run } = this.get(id);
    if (active(record.state) && (settings.model !== undefined || settings.thinking !== undefined)) {
      throw new ToolError('INVALID_ARGS', 'model and thinking are only for resuming a finished agent. Omit them to answer or steer.', id);
    }
    if (run?.question && this.questionVisible(record, scope)) {
      const answers = answerParent(run, message); run.autoResumes = undefined;
      return { action: 'answered' as const, run, answers };
    }
    if (!this.visible(record, scope)) throw new ToolError('NOT_OWNER', `${id} is not a direct child visible in this session. Send from its direct parent on the branch that started it.`, id);
    if (run && !run.settled && !active(run.record.state)) throw new ToolError('NOT_RUNNING', `${id} is still finishing. Wait for it to finish before sending another message.`, id);
    if (record.state === 'stopping') throw new ToolError('NOT_RUNNING', `${id} is stopping. Wait for agent_stop to finish before sending another message.`, id);
    if (run && active(record.state)) {
      run.autoResumes = undefined;
      if (!run.session || !run.session.isStreaming) { run.pendingMessages.push(message); this.event('steered', run, { message }); return { action: 'queued' as const, run }; }
      await run.session.steer(message); this.event('steered', run, { message }); return { action: 'steered' as const, run };
    }
    const next = await this.start({ prompt: message, background: record.background, model: settings.model, thinking: settings.thinking }, scope, config, record);
    return { action: 'resumed' as const, run: next };
  }
  stop(id: string, runId?: string): Promise<StopOutcome> {
    const { record, run } = this.get(id, runId);
    const roots = this.records().filter(item => item.id === id && (!runId || item.runId === runId)).map(item => item.runId);
    const stopKey = `${id}:${[...roots].sort().join(',')}`;
    const existing = this.stops.get(stopKey);
    if (existing) return existing.operation;
    for (const root of roots) this.closedRuns.add(root);
    const targets = [...this.runs.values()].filter(item => roots.includes(item.record.runId) || item.record.ancestors.some(ancestor => roots.includes(ancestor)));
    let requested = false;
    // Abort handlers and change subscribers can stop synchronously. Publish their shared
    // operation before invoking them; cleanup starts once all targets have transitioned.
    const operation = Promise.resolve().then(async () => {
      // Job cleanup can fail independently of model abort. Still join every child before
      // reporting that failure, so callers cannot publish a settled parent prematurely.
      const [jobsResult] = await Promise.allSettled([this.stopJobs(roots), Promise.all(targets.map(target => target.done.promise))]);
      if (jobsResult.status === 'rejected') throw jobsResult.reason;
      const jobs = jobsResult.value;
      const affected = [...targets.map(target => ({ id: target.record.id, state: target.record.state })), ...jobs];
      this.drain();
      return { requested: requested || jobs.length > 0, state: this.get(id, record.runId).record.state,
        cleanup: jobs.some(job => job.cleanup === 'unconfirmed' || job.cleanup === 'pending') ? 'unconfirmed' : 'confirmed', affected };
    }).finally(() => this.stops.delete(stopKey));
    this.stops.set(stopKey, {owner: record.ownerSessionId, operation});
    const cancelled: {target: Execution; queued: boolean}[] = [];
    for (const target of targets) if (active(target.record.state)) {
      requested = true; this.closedRuns.add(target.record.runId);
      const queued = target.record.state === 'queued';
      cancelled.push({target, queued});
      target.autoResumes = undefined;
      if (queued) {
        clearTimeout(target.retry?.timer); target.retry = undefined;
        this.queue = this.queue.filter(item => item !== target);
        target.record.state = 'stopped'; target.record.endedAt = new Date().toISOString(); target.record.elapsedMs = 0;
        target.settled = true; target.detachAbort?.(); target.done.resolve(this.view(target));
      } else target.record.state = 'stopping';
    }
    // Parent abort callbacks can drain the queue: close every target before invoking any.
    for (const {target, queued} of cancelled) {
      target.controller.abort(); if (queued) this.event('failed', target);
    }
    this.changed();
    return operation;
  }
  async shutdown(): Promise<void> {
    this.closing = true;
    clearInterval(this.cleanupTimer); this.cleanupTimer = undefined;
    await Promise.all([...new Set(this.records().filter(record => active(record.state)).map(record => record.id))].map(id => this.stop(id)));
  }
}
