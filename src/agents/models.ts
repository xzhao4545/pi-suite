// Matching/priorities adapted from @tintinweb/pi-subagents 0.23.0 src/model-resolver.ts
// and src/invocation-config.ts (MIT); explicit identities do not use its provider fallback.
import type { ExtensionContext, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { SuiteConfig } from '../runtime/config.ts';
import { ToolError } from '../runtime/errors.ts';
import type { AgentRecord, AgentType, ModelOverrides, ModelSource, StartAgent, ParentContext } from './types.ts';

export function parentModelRuntime(ctx: Pick<ExtensionContext, 'modelRegistry'>): ModelRuntime {
  // Pi keeps this field private (doc/current/agents/models.md#模型运行时桥接). Check the
  // runtime methods, not class identity: CLI bundles and SDK modules can load different classes.
  // Passing undefined would make createAgentSession silently create an independent runtime.
  const runtime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
  if (!runtime || typeof runtime.getModel !== 'function' || typeof runtime.streamSimple !== 'function'
    || typeof runtime.resolveModel !== 'function') {
    throw new ToolError('MODEL_RUNTIME_UNAVAILABLE', 'Pi compatibility error: ModelRegistry.runtime cannot supply the parent model runtime, so child agents and type mentions cannot start; no independent runtime will be created. Check the supported Pi versions in the installation guide.');
  }
  return runtime;
}

export function resolveModel(ctx: Pick<ExtensionContext, 'modelRegistry'>, name: string, source: string, fuzzy = false) {
  const available = ctx.modelRegistry.getAvailable();
  // A provider prefix is an exact identity; never substitute a same-named model elsewhere.
  const exact = available.filter(model => `${model.provider}/${model.id}` === name || (!name.includes('/') && model.id === name));
  const matches = exact.length ? exact : fuzzy && !name.includes('/') ? available.filter(model => `${model.id} ${model.name}`.toLowerCase().includes(name.toLowerCase())) : [];
  if (matches.length !== 1) throw new ToolError('MODEL_UNAVAILABLE', `${source} specifies ${name}, which matches no authenticated model or more than one. Use an exact provider/modelId that is available.`);
  return matches[0];
}
/** Older records only identify explicit fields while the effective source is still parameter. */
export function launchSettings(record: AgentRecord): ModelOverrides {
  return record.launch ?? {
    model: record.modelSource === 'parameter' ? record.model : undefined,
    thinking: record.thinkingSource === 'parameter' ? record.thinking : undefined,
  };
}

export function resolveSettings(ctx: ParentContext, type: AgentType, request: StartAgent, config: SuiteConfig, individual?: ModelOverrides, launch?: ModelOverrides) {
  const override = config.agents.types[type.name];
  const modelOptions: [string | undefined, ModelSource, string, boolean][] = [
    [request.model, 'parameter', launch ? 'agent_send.model' : 'agent_start.model', true],
    [individual?.model, 'individual', `${type.name} individual model`, false],
    [launch?.model, 'parameter', `${type.name} launch model`, false],
    [override?.model, 'type', `agents.types.${type.name}.model`, false],
    [type.model, 'frontmatter', `${type.sourcePath ?? type.name}:model`, true],
    [config.agents.defaultModel, 'default', 'agents.defaultModel', false],
  ];
  const selected = modelOptions.find(([value]) => value !== undefined);
  const model = selected ? resolveModel(ctx, selected[0]!, selected[2], selected[3]) : ctx.model;
  if (!model) throw new ToolError('MODEL_UNAVAILABLE', 'Parent session has no model to inherit. Pass model or set agents.defaultModel.');
  const thinkingOptions: [StartAgent['thinking'], ModelSource][] = [
    [request.thinking, 'parameter'], [individual?.thinking, 'individual'], [launch?.thinking, 'parameter'],
    [override?.thinking, 'type'], [type.thinking, 'frontmatter'], [ctx.thinkingLevel ?? 'off', 'inherited'],
  ];
  const [thinking, thinkingSource] = thinkingOptions.find(([value]) => value !== undefined)!;
  return { model, modelSource: selected?.[1] ?? 'inherited', thinking: thinking!, thinkingSource };
}
