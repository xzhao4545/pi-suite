import { active, type AgentRecord } from './types.ts';
import { launchSettings } from './models.ts';
import { agentTotals } from './run-groups.ts';
import { field, outputRow, part, section, statePart, type StructuredDetails } from '../ui/structured-details.ts';
import { countText, elapsedText, timeText as localTime } from '../ui/format.ts';

export function nextSettings(record: AgentRecord): string | undefined {
  if (active(record.state) || !record.individual) return;
  const launch = launchSettings(record);
  const model = record.individual.model ?? launch.model ?? 'default';
  const thinking = record.individual.thinking ?? launch.thinking ?? 'default';
  return `${model} · ${thinking}`;
}

/** Grouped views show both scopes. Historical run details keep their own counters. */
export function agentDetails(record: AgentRecord, permissions?: {readonly: boolean; canMessage: boolean; canStop: boolean}, readOnlyBanner = false, runs: AgentRecord[] = [record], timeText = localTime): StructuredDetails {
  const context = record.contextUsage, next = nextSettings(record);
  const totals = runs.length > 1 ? agentTotals(record, runs) : undefined;
  const stats = totals ?? record;
  const tokens = stats.usage?.tokens;
  // Pi tracks uncached input, cache reads and cache writes as separate prompt token counts.
  const promptTokens = tokens ? tokens.input + tokens.cacheRead + tokens.cacheWrite : 0;
  return {rows: [
    readOnlyBanner ? [part('Read only', 'meta')] : undefined,
    [part(record.name, 'heading')], field('Type:', record.type), field('ID:', part(record.id, 'id')),
    field('State:', statePart(record.state)), record.activity ? field('Activity:', record.activity) : undefined, null,
    next ? field('Next request:', next) : undefined, field('Model:', `${record.model} · ${record.thinking}`), null,
    ...(permissions ? [field('Read only:', permissions.readonly), field('Can message:', permissions.canMessage), field('Can stop:', permissions.canStop)] : []),
    record.parentRunId ? field('Parent run:', part(record.parentRunId, 'id')) : undefined, null,
    totals ? section(`Session · ${runs.length} runs`) : undefined,
    tokens ? field('Tokens:', part(`input ${countText(tokens.input)} · output ${countText(tokens.output)} · cache read ${countText(tokens.cacheRead)} · cache write ${countText(tokens.cacheWrite)} · total ${countText(tokens.total)}`, 'number')) : undefined,
    tokens ? field('Cache hit rate:', promptTokens > 0 ? part(`${(tokens.cacheRead / promptTokens * 100).toFixed(1)}%`, 'number') : 'unavailable') : undefined,
    stats.usage ? field('Cost:', part(`$${stats.usage.cost.toFixed(6)}`, 'number')) : undefined,
    field('Context:', context ? part(`${context.tokens ?? 'unknown'} / ${context.contextWindow} tokens${context.percent === null ? '' : ` (${context.percent.toFixed(1)}%)`}`, 'number') : 'unavailable'),
    field('Tool calls:', part(stats.toolUses ?? (record.state === 'queued' || record.state === 'starting' ? 0 : 'unavailable'), 'number')),
    field('Runtime:', stats.elapsedMs === undefined ? 'not started' : part(elapsedText(stats.elapsedMs), 'number')),
    ...(totals ? [section('Current run'), field('Tool calls:', record.toolUses ?? 0),
      field('Runtime:', record.elapsedMs === undefined ? 'not started' : elapsedText(record.elapsedMs)),
      record.usage ? field('Tokens:', `${countText(record.usage.tokens.total)} · $${record.usage.cost.toFixed(6)}`) : undefined] : []), null,
    record.state === 'queued' ? field('Queued:', part(`${Math.max(0, Date.now() - Date.parse(record.createdAt)) / 1000}s`, 'number')) : undefined,
    field('Created:', part(timeText(record.createdAt), 'meta')),
    record.startedAt ? field('Started:', part(timeText(record.startedAt), 'meta')) : undefined,
    record.lastUpdateAt ? field('Updated:', part(timeText(record.lastUpdateAt), 'meta')) : undefined,
    ...(record.taskId || record.workflowId ? [null,
      record.taskId ? field('Task:', part(record.taskId, 'id')) : undefined,
      record.workflowId ? field('Workflow:', part(record.workflowId, 'id')) : undefined, null,
    ] : []),
    record.endedAt ? field('Ended:', part(timeText(record.endedAt), 'meta')) : undefined,
    // Prompt and result are free text; titled sections keep them apart from the fields above.
    ...(totals ? [section('Original task'), runs.at(-1)!.prompt] : []),
    section('Input'), record.prompt,
    ...(record.result !== undefined || record.error ? [section('Output'),
      record.error ? field('Error:', part(record.error, 'error')) : undefined,
      record.result === undefined ? undefined : outputRow(record.result, {markdown: true})] : []),
  ]};
}
