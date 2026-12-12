import type { Model } from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { SuiteConfig } from '../runtime/config.ts';
import { agentTypeLocations, agentTypeModelAfterClear, writeAgentType } from '../runtime/config-edit.ts';
import { launchSettings, resolveModel, resolveSettings } from './models.ts';
import { agentTypes } from './catalog.ts';
import { active, type AgentType, type ModelOverrides } from './types.ts';
import { ToolError } from '../runtime/errors.ts';
import type { AgentManager } from './manager.ts';
import { selectValue } from '../ui/select.ts';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ViewerNavigation } from '../ui/viewer/navigation.ts';

export async function chooseModelSettings(ctx: ExtensionContext, title: string, initial: ModelOverrides, inherited: () => Model<any> | undefined, navigation?: ViewerNavigation): Promise<ModelOverrides | undefined> {
  const available = ctx.modelRegistry.getAvailable().sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
  // ModelSelector needs the host's private ModelRuntime and cannot represent clearing an
  // override. Reuse the shared native fuzzy picker without changing the main session model.
  const items = [{ value: '', label: 'No override' }, ...available.map(model => ({
    value: `${model.provider}/${model.id}`, label: `${model.provider}/${model.id}`, description: model.name,
  }))];
  const selected = await selectValue(ctx, `${title} · Model`, items, initial.model ?? '', { filter: true, navigation });
  if (selected === undefined) return;
  const model = selected || undefined;
  const effective = model ? resolveModel(ctx, model, title) : inherited();
  const levels = ['', ...effective ? getSupportedThinkingLevels(effective) : ['off' as const]];
  const thinking = await selectValue(ctx, `${title} · Thinking`, levels.map(value => ({ value, label: value || 'No override' })),
    initial.thinking && levels.includes(initial.thinking) ? initial.thinking : '', {navigation});
  if (thinking === undefined) return;
  return { model, thinking: thinking ? thinking as ModelOverrides['thinking'] : undefined };
}

export async function editTypeModel(ctx: ExtensionContext, config: SuiteConfig, reload: (cwd: string) => void, selectedType?: AgentType, navigation?: ViewerNavigation): Promise<void> {
  let type = selectedType;
  if (!type) {
    const types = agentTypes(ctx.cwd, getAgentDir(), { trusted: ctx.isProjectTrusted(), packageGate: config.agents.packageAgents });
    const selected = await ctx.ui.select('Select agent type', types.map(type => type.name));
    if (selected === undefined) return;
    type = types.find(type => type.name === selected)!;
  }
  const initial = config.agents.types[type.name] ?? {};
  const locations = agentTypeLocations(ctx.cwd, type.name);
  ctx.ui.notify(`${type.name} · model: ${locations.model}\nthinking: ${locations.thinking}`);
  const fallback = () => resolveSettings(ctx, type, { prompt: '' }, { ...config, agents: { ...config.agents,
    types: { [type.name]: { model: agentTypeModelAfterClear(ctx.cwd, type.name) } } } }).model;
  const changes = await chooseModelSettings(ctx, type.name, initial, fallback, navigation);
  if (!changes) return;
  try { await writeAgentType(ctx.cwd, type.name, changes); }
  // Model and thinking may live in different files; reload also reflects any field already
  // saved if the other file reports an I/O error. The write error remains visible to the host.
  finally { reload(ctx.cwd); }
  ctx.ui.notify(`${type.name}: model/thinking saved for new runs`);
}

export async function updateAgentModel(manager: AgentManager, ctx: ExtensionContext, id: string, changes: ModelOverrides, runId?: string): Promise<void> {
  const { record, run } = manager.get(id, runId);
  // Validate even an idle agent's planned model now, so unavailable selections fail at the edit.
  if (changes.model) resolveModel(ctx, changes.model, `${id} individual model`);
  if (run && active(record.state)) {
    // Clearing an individual override restores this execution's launch choices. Type edits
    // made afterwards must not leak into a running or queued execution through this action.
    const resolved = resolveSettings(run.parent.ctx, run.type, { prompt: '' }, run.config, changes, launchSettings(record));
    const session = run.session;
    if (session) {
      await session.setModel(resolved.model, { persist: false });
      session.setThinkingLevel(resolved.thinking, { persist: false });
      run.record.contextUsage = session.getContextUsage();
    }
    if (!run.settled) {
      if (!session && run.record.model !== `${resolved.model.provider}/${resolved.model.id}`) run.record.contextUsage = undefined;
      Object.assign(run.record, { model: `${resolved.model.provider}/${resolved.model.id}`, modelSource: resolved.modelSource,
        thinking: session?.thinkingLevel ?? resolved.thinking, thinkingSource: resolved.thinkingSource });
      run.model = resolved.model;
    }
  }
  if (run) run.record.individual = changes;
  else manager.restore([{ ...record, individual: changes }]);
  manager.changed();
}

export async function editAgentModel(ctx: ExtensionContext, manager: AgentManager, id: string, config: SuiteConfig, runId?: string, navigation?: ViewerNavigation): Promise<void> {
  const { record, run } = manager.get(id, runId);
  const inherited = () => {
    // Records stay editable after their type is disabled: the enabled check runs in
    // resolveType when a new execution starts, not here. Look the type up without that check.
    const live = run && !run.settled ? run : undefined;
    const type = live?.type ?? agentTypes(ctx.cwd, getAgentDir(), { trusted: ctx.isProjectTrusted(), packageGate: config.agents.packageAgents }).find(type => type.name === record.type);
    if (!type) throw new ToolError('AGENT_TYPE', `Unknown agent type: ${record.type}. Restore its definition before clearing the model override.`);
    return resolveSettings(live?.parent.ctx ?? ctx, type, { prompt: '' }, live?.config ?? config, undefined, launchSettings(record)).model;
  };
  const launch = launchSettings(record);
  const initial = { model: record.individual?.model ?? launch.model ?? record.model,
    thinking: record.individual?.thinking ?? launch.thinking ?? record.thinking };
  const changes = await chooseModelSettings(ctx, `${id} (${record.runId}) · next request`, initial, inherited, navigation);
  if (!changes) return;
  // Preselection is a preview, not a request to pin fields inherited from the launch or type.
  if (changes.model === initial.model && !record.individual?.model) changes.model = undefined;
  if (changes.thinking === initial.thinking && !record.individual?.thinking) changes.thinking = undefined;
  // A selector can outlive its run. Never edit a historical copy or redirect to a successor.
  if (manager.get(id).record.runId !== record.runId) throw new ToolError('NOT_RUNNING', `${id} has resumed. Edit its latest run.`, id);
  await updateAgentModel(manager, ctx, id, changes, record.runId);
  ctx.ui.notify(`${id} · next request: ${changes.model ?? 'No override'} · thinking: ${changes.thinking ?? 'No override'}`);
}
