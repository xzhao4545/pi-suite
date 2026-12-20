import { truncateToWidth } from '@earendil-works/pi-tui';
import { toolRenderers, stateLine, type ToolExpandedRow } from '../ui/tool-render.ts';
import { readPageFields } from '../ui/rendering/read-page.ts';
import { agentDisplayName } from './registry.ts';
import { displayNameOf } from '../runtime/display-name.ts';
import { displayName } from '../jobs/launch/name.ts';
import type { ReadPage } from '../runtime/read.ts';
import type { StopOutcome } from '../runtime/tools.ts';
import type { JobSummary } from '../jobs/types.ts';
import { timeText as localTime, type DisplayClock } from '../ui/format.ts';
import { scheduleText } from './schedules/format.ts';
import type { ScheduledAgent } from './schedules/store.ts';
import type { AskParams } from '../ask/schema.ts';
import { exchangeLines, questionRows, type Exchange } from '../ask/exchange.ts';
import { waitQuestions } from '../runtime/wait-render.ts';
import type { WaitResult } from '../runtime/wait.ts';
import type { agentTotals } from './run-groups.ts';
import { usageText, type agentSummary } from './index.ts';

type Summary = ReturnType<typeof agentSummary>;
type Details = { agent: Summary; backgrounded?: boolean; question?: AskParams };
type Args = { id: string; runId?: string };
type StartArgs = { type?: string; name?: string; prompt: string; schedule?: string; background?: boolean };
const pendingRows = (params: AskParams, expanded: boolean) =>
  questionRows(params.questions ?? [{ ...params, question: params.question! }], expanded);
function agentFields(agent: Summary): ToolExpandedRow[] {
  const usage = usageText(agent, '');
  return [
    { label: 'id', value: agent.id }, { label: 'runId', value: agent.runId },
    { label: 'state', value: agent.state, tone: stateLine(agent.state).tone },
    ...agent.model ? [{ label: 'model', value: agent.model }, { label: 'thinking', value: agent.thinking }] : [],
    ...agent.turns !== undefined ? [{ label: 'turns', value: String(agent.turns) }] : [],
    ...agent.toolUses !== undefined ? [{ label: 'toolUses', value: String(agent.toolUses) }] : [],
    ...agent.taskId ? [{ label: 'taskId', value: agent.taskId }] : [],
    ...agent.taskGeneration ? [{ label: 'taskGeneration', value: agent.taskGeneration }] : [],
    ...agent.activity ? [{ label: 'activity', value: agent.activity }] : [],
    ...usage !== undefined ? [{ label: 'usage', value: usage }] : [],
    ...agent.error ? [{ label: 'error', value: agent.error, tone: 'error' as const }] : [],
  ];
}
function scheduleFields({ request, ...schedule }: ScheduledAgent, timeText: DisplayClock): ToolExpandedRow[] {
  const fields = { ...schedule, schedule: scheduleText(schedule.schedule, schedule.scheduleType, timeText),
    createdAt: timeText(schedule.createdAt), nextRun: schedule.nextRun && timeText(schedule.nextRun),
    lastRun: schedule.lastRun && timeText(schedule.lastRun) };
  return [...Object.entries(fields), ...Object.entries(request).map(([key, value]) => [`request.${key}`, value] as const)]
    .flatMap(([key, value]) => value === undefined ? [] : [{ label: key.toLowerCase(), value: String(value) }]);
}
export const startFor = (timeText: DisplayClock) => toolRenderers<StartArgs, (Details & { wait?: WaitResult }) | { schedule: ScheduledAgent }>({
  call: args => args.schedule
    ? { icon: '⏲', tone: 'accent', title: 'Agent schedule', summary: scheduleText(args.schedule, undefined, timeText) }
    : { icon: '⟳', tone: 'accent', title: args.name ?? args.type ?? 'general-purpose',
      summary: truncateToWidth(args.prompt?.split('\n')[0] ?? '', 60), meta: args.name ? [args.type ?? 'general-purpose'] : [] },
  collapsed: (data, args) => 'schedule' in data
    ? { icon: '⏲', tone: 'accent', title: data.schedule.id, summary: data.schedule.request.type, meta: data.schedule.nextRun ? [`next ${timeText(data.schedule.nextRun)}`] : [] }
    : { ...stateLine(data.agent.state), title: data.agent.name,
      preview: data.wait && waitQuestions(data.wait, false, data.agent.id),
      meta: [...args.background === false && data.agent.elapsedMs !== undefined ? [`${(data.agent.elapsedMs / 1000).toFixed(1)}s`]
        : [{ text: data.agent.state, tone: stateLine(data.agent.state).tone! }], ...data.backgrounded ? ['continuing in background'] : []] },
  expanded: data => 'agent' in data ? [...data.wait ? waitQuestions(data.wait, true, data.agent.id) : [], ...agentFields(data.agent),
    { label: 'promptSummary', value: data.agent.promptSummary },
    ...data.agent.resultSummary !== undefined ? [{ label: 'resultSummary', value: data.agent.resultSummary }] : []]
    : scheduleFields(data.schedule, timeText),
});
export const startRenderers = startFor(localTime);
export const listRenderers = toolRenderers<{ agentId?: string; state?: string; scope?: string }, { agents: Summary[]; nextCursor?: string }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Agents', summary: args.agentId ? agentDisplayName(args.agentId) : undefined }),
  collapsed: (data, args) => ({ icon: '', title: 'Agents', summary: `${data.agents.length} ${args.state ?? 'active'} (${args.scope ?? 'session'})`, meta: data.nextCursor ? ['more'] : [] }),
  expanded: data => [...data.agents.flatMap(agent => [
    { ...stateLine(agent.state), title: agent.name, meta: [{ text: agent.state, tone: stateLine(agent.state).tone! }, `${agent.id} · ${agent.runId}`] },
    ...agent.error ? [{ label: 'error', value: agent.error, tone: 'error' as const }] : [],
  ]), ...data.nextCursor ? [{ label: 'more', value: 'next page available', tone: 'warning' as const }] : []],
});
export const getFor = (timeText: DisplayClock) => toolRenderers<Args & { detail?: boolean }, Details & { totals?: ReturnType<typeof agentTotals>; jobs?: JobSummary[]; jobsUnavailable?: string }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Agent', summary: agentDisplayName(args.id, args.runId) }),
  collapsed: ({ agent, question }) => question
    ? { icon: '?', tone: 'warning', title: `${agent.name} → Parent`, preview: pendingRows(question, false) }
    : { ...stateLine(agent.state), title: agent.name, meta: [{ text: agent.state, tone: stateLine(agent.state).tone! }] },
  expanded: ({ agent, totals, question, jobs, jobsUnavailable }, args) => [
    ...question ? pendingRows(question, true) : [], ...agentFields(agent),
    ...totals && totals.runs > 1 ? [{ label: 'session', value: `turns ${totals.turns ?? 0} · tools ${totals.toolUses ?? 0} · ${((totals.elapsedMs ?? 0) / 1000).toFixed(1)}s` },
      ...totals.usage ? [{ label: 'session usage', value: usageText(totals, '')! }] : []] : [],
    ...args.detail ? [
      { label: 'modelSource', value: agent.modelSource }, { label: 'thinkingSource', value: agent.thinkingSource },
      ...agent.contextUsage ? [{ label: 'contextUsage', value: `${agent.contextUsage.tokens ?? 'unknown'}/${agent.contextUsage.contextWindow} tokens${agent.contextUsage.percent === null ? '' : ` · ${agent.contextUsage.percent.toFixed(1)}%`}` }] : [],
      ...agent.lastUpdateAt ? [{ label: 'lastUpdateAt', value: timeText(agent.lastUpdateAt) }] : [],
    ] : [],
    ...jobsUnavailable ? [{ label: 'jobsUnavailable', value: jobsUnavailable, tone: 'warning' as const }] : [],
    ...jobs?.length ? [{ label: 'jobs', value: jobs.map(job => [displayName(job), job.id, job.state, job.cleanup.state, job.cleanup.error].filter(Boolean).join(' · ')).join('\n') }] : []],
});
export const getRenderers = getFor(localTime);
export const readRenderers = toolRenderers<Args & { stream?: string }, Details & ReadPage & { stream: string }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Agent read', summary: agentDisplayName(args.id, args.runId), meta: args.stream ? [args.stream] : [] }),
  collapsed: data => ({ icon: '', title: data.agent.name, summary: `read · ${data.stream} ${data.offset}–${data.nextOffset} / ${data.totalBytes} B`,
    meta: data.firstLine !== undefined && data.lastLine !== undefined ? [`lines ${data.firstLine}–${data.lastLine}`] : [] }),
  expanded: data => [...readPageFields(data), data.text], // Transcript and log text are literal, never Markdown or inferred code.
});
export const sendRenderers = toolRenderers<Args & { message: string }, Details & { action: string; answers?: Exchange[] }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Agent send', summary: agentDisplayName(args.id) }),
  collapsed: ({ agent, action, answers }, args) => ({ icon: action === 'answered' ? '✔' : '→', tone: 'success',
    title: action === 'answered' ? `Parent → ${agent.name}` : `${agent.name} · ${action}`,
    preview: answers ? exchangeLines(answers) : args.message ? [{ icon: '↳', title: args.message, titleTone: 'toolOutput', indent: 2 }] : [] }),
  expanded: ({ agent, action, answers }, args) => answers ? answers.flatMap(({ question, answer }) => [
    { label: 'question', value: question }, { label: 'answer', value: answer, tone: 'success' as const },
  ]) : [...args.message ? [args.message] : [], ...action === 'answered' ? [] : agentFields(agent)],
});
export const stopRenderers = toolRenderers<Args, StopOutcome & { runId: string; name?: string }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Agent stop', summary: agentDisplayName(args.id, args.runId) }),
  collapsed: (data, args) => ({ ...stateLine(data.state), title: data.name ?? agentDisplayName(args.id, args.runId),
    meta: [{ text: data.state, tone: stateLine(data.state).tone! }, { text: `cleanup ${data.cleanup}`,
      tone: ['pending', 'unconfirmed'].includes(data.cleanup) ? 'warning' : 'dim' },
      ...data.affected.length > 1 ? [`+${data.affected.length - 1} affected`] : []] }),
  expanded: (data, args) => [{ label: 'runId', value: data.runId }, { label: 'requested', value: String(data.requested) },
    { label: 'cleanup', value: data.cleanup, tone: ['pending', 'unconfirmed'].includes(data.cleanup) ? 'warning' : 'dim' },
    { label: 'affected', value: data.affected.map(item => {
      const name = item.id === args.id ? data.name ?? displayNameOf(item.id, data.runId) : displayNameOf(item.id);
      return `${name}: ${item.state}${item.cleanup ? ` (cleanup ${item.cleanup})` : ''}`;
    }).join('\n') }],
});
