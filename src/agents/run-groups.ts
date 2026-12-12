import type { AgentRecord } from './types.ts';

// Keep the browser's representative in the same order as manager.get(id).
export const compareRunRecency = (a: AgentRecord, b: AgentRecord): number =>
  b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId);

export function groupAgentRuns(records: Iterable<AgentRecord>): Map<string, AgentRecord[]> {
  const groups = new Map<string, AgentRecord[]>();
  for (const record of records) {
    const runs = groups.get(record.id);
    if (runs) runs.push(record);
    else groups.set(record.id, [record]);
  }
  for (const runs of groups.values()) runs.sort(compareRunRecency);
  return groups;
}

/** Sum run deltas only for presentation. The representative can be newer than its
 * grouped snapshot (ticker/streaming), and context is a gauge, not a counter. */
export function agentTotals(current: AgentRecord, runs: readonly AgentRecord[]) {
  let elapsedMs: number | undefined, toolUses: number | undefined, turns: number | undefined;
  let usage: AgentRecord['usage'];
  for (const item of runs) {
    const run = item.runId === current.runId ? current : item;
    if (run.elapsedMs !== undefined) elapsedMs = (elapsedMs ?? 0) + run.elapsedMs;
    if (run.toolUses !== undefined) toolUses = (toolUses ?? 0) + run.toolUses;
    if (run.turns !== undefined) turns = (turns ?? 0) + run.turns;
    if (!run.usage) continue;
    if (!usage) usage = { tokens: { ...run.usage.tokens }, cost: run.usage.cost };
    else {
      usage.cost += run.usage.cost;
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) usage.tokens[key] += run.usage.tokens[key];
    }
  }
  return { runs: runs.length, elapsedMs, toolUses, turns, usage };
}
