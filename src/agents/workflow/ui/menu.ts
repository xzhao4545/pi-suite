// Menu/control scope adapted from pi-subagents 0.23.0 ui/workflow-menu.ts and workflow-dialog.ts.
import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { SuiteConfig } from '../../../runtime/config.ts';
import type { Dock } from '../../../ui/dock.ts';
import { pendingActions, type DetailAction } from '../../../ui/actions.ts';
import { DetailsView, showDetails } from '../../../ui/details.ts';
import { openReading } from '../../../ui/reading.ts';
import { selectValue } from '../../../ui/select.ts';
import type { ScrollView } from '../../../ui/scroll.ts';
import { showJobLog } from '../../../jobs/log-viewer.ts';
import { resolveWorkspace } from '../../../jobs/workspace.ts';
import type { AgentsModule } from '../../index.ts';
import { showAgent, type AgentJobViewer } from '../../viewer.ts';
import type { OwnedWorkflowTask } from '../entry.ts';
import { workflowSummary, type WorkflowsModule } from '../index.ts';
import { workflowActive } from '../manager.ts';
import { collapse, displayState } from '../progress/index.ts';
import { listSavedWorkflows, readSavedWorkflow } from '../saved.ts';
import { WorkflowProgress, workflowDetails } from './progress.ts';
import { part } from '../../../ui/structured-details.ts';
import { ViewerNavigation } from '../../../ui/viewer/navigation.ts';
import { browse, browseState, type BrowsePage, type BrowseState } from '../../../ui/browser.ts';

type Deps = {workflows: WorkflowsModule; agents: AgentsModule; dock: Dock; config: () => SuiteConfig; jobs?: AgentJobViewer};
function workflowControls(ctx: ExtensionContext, deps: Deps, task: OwnedWorkflowTask, replay: () => void): DetailAction[] {
  const manager = deps.workflows.manager, pending = pendingActions(manager), {ui} = ctx;
  const idle = () => !pending.current(task.id);
  const controllable = () => idle() && workflowActive(task) && !task.abortController.signal.aborted;
  return [
    {key: 'p', label: 'Pause', available: () => controllable() && task.status === 'running',
      run: () => pending.run(task.id, 'pausing', async () => { if (await manager.pause(task.id)) ui.notify('Workflow paused.'); }, ui)},
    {key: 'p', label: 'Resume', available: () => controllable() && task.status === 'paused',
      run: () => pending.run(task.id, 'resuming', () => manager.resume(task.id), ui)},
    {key: 'x', label: 'Stop', confirm: true, available: controllable,
      run: () => pending.run(task.id, 'stopping', () => manager.stop(task.id), ui)},
    {key: 'r', label: 'Replay journal', available: () => idle() && !workflowActive(task) && Boolean(task.journalPath), run: replay},
  ];
}
async function replayWorkflow(ctx: ExtensionContext, deps: Deps, task: OwnedWorkflowTask, navigation: ViewerNavigation): Promise<void> {
  const replay = await deps.workflows.admit().start({scriptPath: task.scriptPath, args: task.args, resumeFromRunId: task.id}, deps.agents.scope(ctx), deps.config());
  await showWorkflow(ctx, deps, replay, navigation);
}
export async function showWorkflow(ctx: ExtensionContext, deps: Deps, task: OwnedWorkflowTask, navigation = new ViewerNavigation()): Promise<void> {
  let reader: ScrollView | undefined, selectedAgent: string | undefined;
  let content: WorkflowProgress | undefined;
  for (; !navigation.closed;) {
    let action = '';
    deps.dock.setDetail(true);
    try {
      await openReading<void>(ctx, (tui, theme, keys, done) => {
        // A workflow may settle while this detail remains open. Keep availability live,
        // so completion exposes replay and removes controls without a close/reopen cycle.
        const progress = content ??= new WorkflowProgress(task, true, theme);
        const view = new DetailsView(tui, () => `Subagents ▸ Workflow · ${workflowSummary(task)}`, progress, done, [
          {key: 'enter', label: 'Open children / gates', run: () => { action = 'children'; done(); }},
          ...workflowControls(ctx, deps, task, () => { action = 'replay'; done(); }),
        ], reader, theme, {navigation, keys, pending: pendingActions(deps.workflows.manager)});
        view.reader.setContent(progress); reader = view.reader;
        const off = deps.workflows.subscribeDisplay(id => { if (id === undefined || id === task.id) { progress.invalidate(); tui.requestRender(); } });
        const timer = setInterval(() => { if (workflowActive(task)) tui.requestRender(); }, 1000); timer.unref();
        const dispose = view.dispose.bind(view);
        return Object.assign(view, {dispose() { dispose(); off(); clearInterval(timer); }});
      });
    } finally { deps.dock.setDetail(false); }
    // Only a nested reader or selector needs a focus handoff.
    if (!action || navigation.closed) return;
    const manager = deps.workflows.manager;
    if (action === 'replay') await replayWorkflow(ctx, deps, task, navigation);
    else {
      const rows = collapse(task.workflowProgress).agents;
      selectedAgent = await selectValue(ctx, 'Workflow children', rows.map(row => ({value: String(row.index),
        label: `#${row.index} ${row.label} · ${displayState(row, workflowActive(task))}`})), selectedAgent, {navigation});
      if (selectedAgent === undefined) continue;
      const row = rows.find(row => String(row.index) === selectedAgent)!;
      const state = displayState(row, workflowActive(task));
      const controls = [...row.recordId ? ['Transcript'] : [], ...row.gateJobId ? ['Gate stdout', 'Gate stderr'] : [],
        ...task.control && ['queued', 'running'].includes(state) ? ['Skip'] : [],
        ...task.control && state === 'running' ? ['Retry'] : []];
      if (!controls.length) { ctx.ui.notify('No transcript, gate log or control for this row.'); continue; }
      const control = await selectValue(ctx, `#${row.index} ${row.label}`, controls.map(label => ({value: label, label})), undefined, {navigation});
      if (control === 'Transcript') {
        const record = deps.agents.manager.get(row.recordId!).record;
        await showAgent(ctx, deps.agents, deps.dock, record.id, record.runId, deps.config, false, deps.jobs, navigation);
      } else if (control?.startsWith('Gate ')) {
        const jobs = manager.jobManager(), {job, live} = await jobs.get(row.gateJobId!, await resolveWorkspace(task.cwd));
        await showJobLog(ctx, deps.dock, jobs, job, control === 'Gate stdout' ? 'stdout' : 'stderr', live, navigation);
      } else if (control === 'Skip' || control === 'Retry') {
        const accepted = control === 'Skip' ? task.control?.skip(row.index) : task.control?.retry(row.index);
        if (!accepted) ctx.ui.notify(`${control} is unavailable for this child.`);
      }
    }
  }
}
interface WorkflowPage extends BrowsePage { saved?: boolean; savedState?: BrowseState }
export async function showWorkflows(ctx: ExtensionContext, deps: Deps, page: WorkflowPage): Promise<void> {
  const navigation = page.navigation ?? new ViewerNavigation();
  let saved = page.saved ?? false;
  const states = [page.state, page.savedState ??= browseState()];
  states[Number(saved)].focus = page.state.focus;
  for (; !navigation.closed;) {
    const resources = {trusted: ctx.isProjectTrusted(), packageGate: deps.config().agents.packageWorkflows, agentDir: getAgentDir()};
    const names = saved ? listSavedWorkflows(ctx.cwd, resources) : [];
    const sources = new Map(names.map(name => [name, readSavedWorkflow(name, ctx.cwd, resources)]));
    let action = saved ? 'View script' : 'Open workflow', changed = false;
    const selected = await browse(ctx, deps.dock, { title: 'Subagents', state: states[Number(saved)], pages: page.pages, navigation,
      selection: item => saved ? {name: item.value} : {name: deps.workflows.manager.get(item.value).meta?.name ?? 'Workflow', id: item.value},
      controls: [{ key: 's', label: 'View', selected: () => saved ? 'saved' : 'runs',
        items: () => [{value: 'runs', label: 'Runs'}, {value: 'saved', label: 'Saved'}],
        select: (value, done) => { const previous = states[Number(saved)]; saved = value === 'saved'; page.saved = saved;
          states[Number(saved)].focus = previous.focus; changed = true; done(); } }],
      pending: saved ? undefined : pendingActions(deps.workflows.manager),
      subscribe: refresh => saved ? () => {} : deps.workflows.subscribeDisplay(() => refresh()), refreshOnTick: true, ticking: () => !saved && deps.workflows.hasActive(),
      items: () => saved ? names.map(name => ({value: name, label: name, details: () => {
        const source = sources.get(name)!;
        return {rows: [source.ok ? source.script : [part(source.message, 'error')]]};
      }})) : deps.workflows.list().sort((a, b) => b.startTime - a.startTime).map(task => ({value: task.id, status: task.status, label: workflowSummary(task),
        details: () => workflowDetails(task)})),
      actions: (item, done) => {
        const run = (label: string) => () => { action = label; done(item.value); };
        if (saved) return [{key: 'n', label: 'Start', run: run('Start')}];
        const task = deps.workflows.manager.get(item.value);
        return workflowControls(ctx, deps, task, run('Replay journal'));
      },
    });
    if (changed) continue;
    if (selected === undefined || navigation.closed) return;
    if (!saved) {
      const task = deps.workflows.manager.get(selected);
      if (action === 'Open workflow') await showWorkflow(ctx, deps, task, navigation);
      else await replayWorkflow(ctx, deps, task, navigation);
      continue;
    }
    const source = readSavedWorkflow(selected, ctx.cwd, resources);
    if (!source.ok) throw new Error(source.message);
    if (action === 'View script') await showDetails(ctx, deps.dock, selected, {rows: [source.script]}, 'text', navigation);
    else if (action === 'Start') {
      const manager = deps.workflows.admit();
      const input = await ctx.ui.input('Workflow args (JSON; empty uses no args)');
      if (input === undefined) continue;
      const args: unknown = input.trim() ? JSON.parse(input) : undefined;
      const task = await manager.start({name: selected, args}, deps.agents.scope(ctx), deps.config());
      await showWorkflow(ctx, deps, task, navigation);
    }
  }
}
