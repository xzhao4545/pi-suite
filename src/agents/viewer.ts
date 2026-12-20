import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Dock } from '../ui/dock.ts';
import type { InlineRequest } from '../ui/inline-input.ts';
import { pendingActions } from '../ui/actions.ts';
import { DetailsView } from '../ui/details.ts';
import { openReading, withReadingScreen } from '../ui/reading.ts';
import { Transcript } from '../ui/transcript.ts';
import { active } from './types.ts';
import { executionRow } from '../ui/dock/line.ts';
import { transcript } from './records.ts';
import { AgentsModule } from './index.ts';
import { editAgentModel } from './model-editor.ts';
import type { SuiteConfig } from '../runtime/config.ts';
import type { ScrollView } from '../ui/scroll.ts';
import { jobActions, type ViewerDeps } from '../jobs/viewer.ts';
import { timedJob } from '../jobs/viewer/metadata.ts';
import { isActive as jobActive } from '../jobs/state.ts';
import { ViewerNavigation } from '../ui/viewer/navigation.ts';
import { agentInformation } from '../ui/viewer/agent-information.ts';
import { WORKING_INTERVAL_MS, workingLine } from '../ui/working.ts';
import { PresentationTicker } from '../ui/ticker.ts';
import { agentDetails, nextSettings } from './viewer-info.ts';
import { agentTotals, compareRunRecency } from './run-groups.ts';
import { showDetails } from '../ui/details.ts';
import { displayName as jobName, jobCompactStatus, jobStatus } from '../jobs/index.ts';
import { browse, browseState, compareActivity } from '../ui/browser.ts';
import { jobDetailView } from '../jobs/query.ts';
import type { JobSummary } from '../jobs/types.ts';

export type AgentJobViewer = { pi: ExtensionAPI; viewer: ViewerDeps };
export async function showAgentJobs(ctx: ExtensionContext, deps: AgentJobViewer, runId: string, readonly: boolean, navigation = new ViewerNavigation()): Promise<void> {
  const release = deps.viewer.notifications.hold();
  const viewState = browseState();
  try { for (; !navigation.closed;) {
    // Creator ancestry selects the entire execution subtree, including jobs left by
    // collected children. Task references and another run of this agent do not confer ownership.
    const current = () => deps.viewer.jobs.createdBy([runId], jobActive);
    const initial = current();
    if (!initial.length) { ctx.ui.notify('No active jobs for this run'); return; }
    let first: JobSummary[] | undefined = initial, displayed = new Map<string, JobSummary>(), measuredAt = performance.now();
    const selected = await browse(ctx, deps.viewer.dock, { title: 'Subagents', page: 'Jobs', scope: 'Run subtree', state: viewState, navigation,
      selection: item => ({name: jobName(displayed.get(item.value)!)}),
      layout: {truncatePrimary: ({item, maxWidth, theme}) => {
        const job = timedJob(displayed.get(item.value)!, measuredAt);
        return executionRow(jobName(job), jobStatus(job), jobCompactStatus(job), maxWidth, theme);
      }},
      subscribe: refresh => deps.viewer.jobs.control().subscribe(refresh), ticking: () => displayed.size > 0,
      // Index the item snapshot once: native layout must not rescan creator ancestry per row.
      items: () => {
        const items = (first ?? current()).sort((a, b) => compareActivity(a, b, jobActive));
        first = undefined; measuredAt = performance.now();
        displayed = new Map(items.map(job => [job.id, job]));
        return items.map(job => ({ value: job.id, label: jobName(job),
          search: `${job.id} ${jobName(job)} ${job.state} ${job.command} ${job.cwd}`, details: () => jobDetailView(timedJob(job, measuredAt), true, 'preview', deps.viewer.dock.clock) }));
      },
    });
    if (selected === undefined) return;
    const job = current().find(job => job.id === selected);
    if (!job) continue;
    await jobActions(deps.pi, ctx, deps.viewer, job.id, readonly, job.cwd, navigation);
  } } finally { release(); }
}

export function agentControls(ctx: ExtensionContext, agents: Pick<AgentsModule, 'manager' | 'scope'>, id: string, runId: () => string, readonly: boolean) {
  const pending = pendingActions(agents.manager);
  const get = () => agents.manager.get(id, runId());
  const busy = () => Boolean(pending.current(runId()));
  const stop = () => {
    const target = runId(), {ui} = ctx;
    pending.run(target, 'stopping', async () => {
      const outcome = await agents.manager.stop(id, target);
      ui.notify(`${id} ${outcome.state} · cleanup ${outcome.cleanup}`);
    }, ui);
  };
  const canStop = () => { const run = get().run; return Boolean(!readonly && !busy() && run && !run.settled && active(run.record.state) && run.record.state !== 'stopping'); };
  const canMessage = () => {
    if (readonly) return false;
    const { record, run } = get(), scope = agents.scope(ctx);
    if (agents.manager.get(id).record.runId !== record.runId) return false;
    if (!run || run.settled) return !active(record.state) && !agents.manager.isStopping(id) && agents.manager.visible(record, scope);
    // The public state can still say running while the SDK session is closing.
    if (!active(run.record.state) || run.record.state === 'queued' || run.record.state === 'stopping') return false;
    return run.question ? agents.manager.questionVisible(record, scope) : agents.manager.visible(record, scope);
  };
  const canEditModel = () => !readonly && agents.manager.get(id).record.runId === runId();
  return { get, canStop, canMessage, canEditModel, stop, busy, pending };
}

export function agentMessage(ctx: ExtensionContext, agents: Pick<AgentsModule, 'manager' | 'scope' | 'admitSend'>, id: string, runId: string,
  readonly: boolean, config: () => SuiteConfig, sent?: (result: Awaited<ReturnType<AgentsModule['manager']['send']>>) => void): InlineRequest {
  const {get, canMessage} = agentControls(ctx, agents, id, () => runId, readonly);
  const {record, run} = get();
  const prompt = run?.question ? `Answer ${record.name}: ${run.question.questions.map(item => item.question).join(' · ')}`
    : active(record.state) ? `Message ${record.name}: ` : `Resume ${record.name}: `;
  return {multiline: true, prompt, submit: async message => {
    // The composer can outlive a run; never send an old reader's input to its successor.
    if (!canMessage()) throw new Error('This run no longer accepts messages');
    const result = await agents.admitSend(id).send(id, message, agents.scope(ctx), config());
    sent?.(result);
    return result.answers ? `${record.name}: ${result.answers.map(item => item.answer).join(' · ')}` : `${record.name}: ${result.action}`;
  }};
}

export async function performAgentAction(action: string, ctx: ExtensionContext, agents: Pick<AgentsModule, 'manager' | 'scope'>,
  id: string, runId: string, readonly: boolean, config: () => SuiteConfig, jobs?: AgentJobViewer, navigation = new ViewerNavigation()): Promise<void> {
  if (action === 'jobs') await showAgentJobs(ctx, jobs!, runId, readonly, navigation);
  else if (action === 'model' && !readonly) await editAgentModel(ctx, agents.manager, id, config(), runId, navigation);
  else if (action === 'background' && !readonly) agents.manager.sendToBackground(id, runId);
}

export const showAgent = (...args: Parameters<typeof readAgent>): Promise<void> =>
  withReadingScreen(args[0], () => readAgent(...args));

async function readAgent(ctx: ExtensionContext, agents: Pick<AgentsModule, 'manager' | 'scope' | 'renderer' | 'customRendererLookup' | 'admitSend'>, dock: Dock, id: string, runId: string, config: () => SuiteConfig, readonly = false, jobs?: AgentJobViewer, navigation = new ViewerNavigation()): Promise<void> {
  const { manager } = agents;
  // Only a reader opened on the latest run follows successors; history stays pinned.
  const follow = manager.get(id).record.runId === runId;
  let release = manager.retain(runId);
  let content: Transcript | undefined, reader: ScrollView | undefined;
  let revision: ReturnType<typeof transcript> = [], transcriptError: string | undefined;
  const { get, canStop, canMessage, canEditModel, stop, pending } = agentControls(ctx, agents, id, () => runId, readonly);
  // Only settled predecessors are immutable; refresh the representative on every paint.
  const runs = () => {
    if (!follow) return [get().record];
    const scope = agents.scope(ctx);
    return manager.records().filter(item => item.id === id && (readonly || manager.visible(item, scope) || item.runId === runId))
      .sort(compareRunRecency);
  };
  let group = runs();
  const syncRun = () => {
    if (!follow) return;
    const latest = manager.get(id).record.runId;
    if (latest === runId) return;
    const releaseNext = manager.retain(latest);
    release(); release = releaseNext; runId = latest;
    group = runs(); transcriptError = undefined;
  };
  const suiteLookup = agents.customRendererLookup();
  // Look up the current child lazily: a successor may still be binding its extensions.
  const lookup = {
    getMessageRenderer: (type: string) => (get().run?.customRenderers ?? suiteLookup).getMessageRenderer(type),
    getEntryRenderer: (type: string) => (get().run?.customRenderers ?? suiteLookup).getEntryRenderer(type),
  };
  let refresh: (() => void) | undefined;
  // Keep the run lease current even while a nested page owns the screen.
  const unsubscribe = manager.subscribe(() => { syncRun(); refresh?.(); });
  // A busy owner reused across reloads may still deliver partial output on the lifecycle channel.
  const unsubscribeOutput = manager.subscribeOutput?.(output => { if (output === runId) refresh?.(); });
  try { for (; !navigation.closed;) {
    syncRun();
    dock.setDetail(true);
    let action: 'model' | 'jobs' | 'details' | undefined;
    try {
      await openReading<void>(ctx, (tui, theme, keys, done) => {
        // A retained child renderer has its admission-time zone, even after /reload.
        // Use the viewing session for dated Suite cards; keep child-specific tools (e.g. Ask parent).
        const body = content ??= new Transcript(tui, get().record.cwd, name => {
          const child = get().run?.renderers?.get(name);
          return child && !['agent_start', 'agent_get', 'job_get', 'job_read'].includes(name) ? child : agents.renderer(name);
        }, { theme, ...lookup });
        const view = new DetailsView(tui, () => '', body, done, [
          { key: 'c', label: 'Model / thinking', available: canEditModel, run: () => { action = 'model'; done(); } },
          { key: 'm', label: 'Message', available: canMessage, input: () => agentMessage(ctx, agents, id, runId, readonly, config,
            ({action}) => { if (action === 'resumed') view.reader.follow(); }) },
          { key: 'd', label: 'Details', run: () => { action = 'details'; done(); } },
          { key: 'o', label: 'Tools', run: () => { body.toggleTools(); view.invalidate(); } },
          { key: 'h', label: 'Thinking', run: () => { body.toggleThinking(); view.invalidate(); } },
          { key: 'j', label: 'Jobs', available: () => jobs !== undefined, run: () => { action = 'jobs'; done(); } },
          { label: 'Background', key: 'b', available: () => !readonly && agents.manager.canSendToBackground(id, runId), run: () => { agents.manager.sendToBackground(id, runId); } },
          { label: 'Stop subtree', key: 'x', confirm: true, target: () => runId, available: canStop, run: stop },
        ], reader, theme, {title: false, navigation, keys, pending,
          bottom: width => {
            const { record, run } = get();
            const summary = group.length > 1 ? { ...record, ...agentTotals(record, group) } : record;
            return agentInformation(summary, Boolean(run?.question), readonly, view.reader, width, theme, follow ? nextSettings(record) : undefined);
          },
          status: () => ['starting', 'running'].includes(get().record.state) ? workingLine(theme) : undefined});
        if (!reader) view.reader.follow();
        reader = view.reader;
        const clock = new PresentationTicker(() => true, () => tui.requestRender(), WORKING_INTERVAL_MS);
        refresh = () => {
          const { record, run } = get();
          let entries: ReturnType<typeof transcript> | undefined;
          try { entries = transcript(record, run); transcriptError = undefined; }
          catch (error) {
            // An unreadable saved transcript must not break synchronous manager notifications.
            const message = error instanceof Error ? error.message : String(error);
            if (transcriptError !== message) ctx.ui.notify(message, 'error');
            transcriptError = message;
          }
          // Several tools can stream concurrently. Compare every immutable entry identity,
          // since an unchanged last tool result says nothing about an earlier live tail.
          if (entries && (entries.length !== revision.length || entries.some((entry, index) => entry !== revision[index]))) {
            revision = entries;
            view.reader.markNewOutput();
            body.setEntries(entries); view.reader.setContent(body);
          }
          clock.update(active(record.state));
          tui.requestRender();
        };
        refresh();
        const dispose = view.dispose.bind(view);
        return Object.assign(view, { dispose: () => {refresh = undefined; clock.stop(); dispose();} });
      });
    } finally { dock.setDetail(false); }
    if (!action || navigation.closed) return;
    // Only navigation hands off focus. Keep the reader and its run lease across nested pages.
    try {
      if (action === 'details') await showDetails(ctx, dock, 'Subagents ▸ Details', agentDetails(get().record, {readonly, canMessage: canMessage(), canStop: canStop()}, false, group, dock.clock), 'text', navigation);
      else await performAgentAction(action, ctx, agents, id, runId, readonly, config, jobs, navigation);
    } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error'); }
  } } finally { unsubscribe(); unsubscribeOutput?.(); release(); }
}
