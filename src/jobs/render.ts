import type { MessageRenderer } from '@earendil-works/pi-coding-agent';
import { Box, truncateToWidth } from '@earendil-works/pi-tui';
import { displayNameOf } from '../runtime/display-name.ts';
import { sanitizeText } from '../runtime/text.ts';
import { elapsedText, timeText as localTime, type DisplayClock } from '../ui/format.ts';
import { readingText } from '../ui/reading.ts';
import { readPageFields } from '../ui/rendering/read-page.ts';
import { toolRenderers, toolLine, stateLine, type ToolExpandedRow, type ToolLine } from '../ui/tool-render.ts';
import type { PageText, ReadPage } from '../runtime/read.ts';
import type { StopOutcome } from '../runtime/tools.ts';
import { displayName } from './launch/name.ts';
import { jobDisplayName } from './registry.ts';
import type { JobSummary } from './types.ts';

export const JOB_SCREEN = 'pi-suite:job-screen';
export type JobScreenDetails = Pick<JobSummary, 'id' | 'state'> & { name?: string; screenLines: string[] };
type JobDetails = { job: JobSummary; attach?: string; screenLines?: string[] };

function screenCaption({ id, state, name = jobDisplayName(id) }: Omit<JobScreenDetails, 'screenLines'>): ToolLine {
  return { icon: '', title: 'Job screen', summary: name,
    meta: [{ text: state, tone: stateLine(state).tone! }, ...name === id ? [] : [id]] };
}
// Keep a terminal row a row, including indentation and blank rows. Never reflow it as Markdown.
const screenBody = (screenLines: string[]) => {
  const lines = screenLines.map(sanitizeText);
  return readingText(() => lines);
};
export const jobScreenRenderer: MessageRenderer<JobScreenDetails> = ({ details }, { expanded, outputPad }, theme) => {
  // A persisted transfer can predate structured details; let Pi show its original content.
  if (!details?.screenLines) return;
  const box = new Box(outputPad, 0, text => theme.bg('customMessageBg', text));
  box.addChild(readingText(width => [toolLine(theme, screenCaption(details), width)]));
  if (expanded) box.addChild(screenBody(details.screenLines));
  return box;
};
type JobArgs = { id: string };
type StartArgs = { name?: string; command?: string; mode?: string };
type ReadArgs = JobArgs & { stream?: string };
type ReadDetails = ReadPage & { id: string; name?: string; stream: string; stderrBytes?: number };
type WriteArgs = JobArgs & { input?: string; keys?: string[]; paste?: string; sensitive?: boolean };
// Saved receipts may predate the input counts; the job snapshot still names the target.
type WriteDetails = JobDetails & { bytesSent?: number; stdinClosed?: boolean };
const cleanupTone = (cleanup: string) => cleanup === 'pending' || cleanup === 'unconfirmed' ? 'warning' as const : 'dim' as const;
function jobFields(job: JobSummary): ToolExpandedRow[] {
  const exit = job.exitCode ?? job.signal;
  return [
    // Jobs execute through Pi's Bash selection (including Git Bash/WSL on Windows).
    { command: job.command, shell: 'bash', label: 'command' }, { label: 'cwd', value: job.cwd },
    ...job.timeoutMs ? [{ label: 'timeout', value: `${job.timeoutMs}ms` }] : [],
    ...job.taskId ? [{ label: 'task', value: `${job.taskId} · source generation: ${job.taskGeneration ?? 'unavailable (legacy link expired)'}` }] : [],
    { label: 'state', value: job.state, tone: stateLine(job.state).tone },
    ...job.elapsedMs !== undefined ? [{ label: 'runtime', value: elapsedText(job.elapsedMs) }] : [],
    ...job.exitCode !== null || job.signal ? [{ label: 'exit', value: String(exit) }] : [],
    ...job.stopReason ? [{ label: 'stop reason', value: job.stopReason }] : [],
    ...job.completionReason ? [{ label: 'completion', value: job.completionReason }] : [],
    { label: 'cleanup', value: job.cleanup.state, tone: cleanupTone(job.cleanup.state) },
    ...job.cleanup.error ? [{ label: 'cleanup error', value: job.cleanup.error, tone: 'warning' as const }] : [],
    ...job.monitor ? [{ label: 'monitor', value: `${job.monitor.config.strategy ?? 'stream'} · events ${job.monitor.events} (${job.monitor.notifiedEvents} notified)` }] : [],
    ...job.handsFree ? [{ label: 'supervision', value: `${job.handsFree.config.mode} · updates ${job.handsFree.updates} · output ${job.handsFree.totalCharsSent}/${job.handsFree.config.maxTotalChars} chars` }] : [],
    ...job.creator ? [{ label: 'created by', value: `${job.creator.agentId ?? job.creator.workflowId} ${job.creator.runId}` }] : [],
    ...job.error ? [{ label: 'error', value: job.error, tone: 'error' as const }] : [],
  ];
}
export const startRenderers = toolRenderers<StartArgs, JobDetails>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Job', summary: truncateToWidth(args.name ?? args.command?.split('\n')[0] ?? 'agent', 60), meta: [args.mode ?? 'pipe'] }),
  collapsed: ({ job, attach, screenLines }) => screenLines
    ? screenCaption({ id: job.id, state: job.state, name: displayName(job) })
    : { ...stateLine(job.state), title: displayName(job),
      meta: [{ text: job.state, tone: stateLine(job.state).tone! }, job.mode, ...job.timeoutMs ? [`timeout ${job.timeoutMs / 1000}s`] : [],
        ...attach ? [attach === 'transfer' ? 'screen returned' : 'left terminal'] : [], job.id] },
  expanded: ({ job, screenLines }, _args, text) => screenLines ? screenBody(screenLines) : [...jobFields(job), text],
});
export const listRenderers = toolRenderers<{ state?: string; scope?: string }, { jobs: JobSummary[]; nextCursor?: string; errors: string[] }>({
  call: () => ({ icon: '⟳', tone: 'accent', title: 'Jobs' }),
  collapsed: (data, args) => ({ icon: '', title: 'Jobs', summary: `${data.jobs.length} ${args.state ?? 'active'} (${args.scope ?? 'session'})`, meta: data.nextCursor ? ['more'] : [] }),
  expanded: data => [...data.jobs.flatMap(job => [
    { ...stateLine(job.state), title: displayName(job), meta: [{ text: job.state, tone: stateLine(job.state).tone! },
      `${((job.elapsedMs ?? Date.now() - Date.parse(job.startedAt ?? job.createdAt)) / 1000).toFixed(1)}s`,
      { text: `cleanup ${job.cleanup.state}`, tone: cleanupTone(job.cleanup.state) }, job.id] },
    ...job.error ? [{ label: 'error', value: job.error, tone: 'error' as const }] : [],
  ]), ...data.errors.map(error => ({ label: 'history error', value: error, tone: 'error' as const })),
    ...data.nextCursor ? [{ label: 'more', value: 'next page available', tone: 'warning' as const }] : []],
});
export const getFor = (timeText: DisplayClock) => toolRenderers<JobArgs, JobDetails & { live: boolean }>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Job', summary: jobDisplayName(args.id) }),
  collapsed: ({ job }) => ({ ...stateLine(job.state), title: displayName(job),
    meta: [{ text: job.state, tone: stateLine(job.state).tone! }, ...job.error ? [{ text: 'error', tone: 'error' as const }] : [], job.id] }),
  expanded: ({ job, live }) => [...jobFields(job),
    { label: 'created', value: timeText(job.createdAt) },
    ...job.startedAt ? [{ label: 'started', value: timeText(job.startedAt) }] : [],
    ...job.endedAt ? [{ label: 'ended', value: timeText(job.endedAt) }] : [],
    { label: 'live', value: String(live) }],
});
export const getRenderers = getFor(localTime);

/** Keep the selected lines (including search context); never parse user text as a timestamp. */
export function logPageText({ text, times }: PageText, clock: DisplayClock): string {
  if (!times?.length) return text;
  let from = 0, shown = '';
  for (const [start, end, at] of times) {
    shown += text.slice(from, start) + clock(at, true);
    from = end;
  }
  return shown + text.slice(from);
}
export const readFor = (timeText: DisplayClock) => toolRenderers<ReadArgs, ReadDetails>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Job read', summary: jobDisplayName(args.id), meta: args.stream ? [args.stream] : [] }),
  collapsed: data => {
    const title = data.name ?? jobDisplayName(data.id);
    return { icon: '', title, summary: `read · ${data.stream} ${data.offset}–${data.nextOffset} / ${data.totalBytes} B`,
      meta: [...data.firstLine !== undefined && data.lastLine !== undefined ? [`lines ${data.firstLine}–${data.lastLine}`] : [],
        ...data.matches !== undefined ? [`${data.matches}${data.endOfStream ? '' : '+'} matches`] : [], ...title === data.id ? [] : [data.id]] };
  },
  expanded: data => [...readPageFields(data),
    ...data.stderrBytes !== undefined ? [{ label: 'stderrBytes', value: String(data.stderrBytes) }] : [], logPageText(data, timeText)],
});
export const readRenderers = readFor(localTime);
export const writeRenderers = toolRenderers<WriteArgs, WriteDetails>({
  // Never put input into a call line, including the host's expanded call slot.
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Job input', summary: jobDisplayName(args.id) }),
  // Successful receipts contain only counts. Redact diagnostics, not coincidental receipt words.
  redact: (args, text, isError) => args.sensitive && isError ? [args.input, args.paste, ...(args.keys ?? [])].reduce<string>((shown, value) =>
    value && sanitizeText(value) ? shown.replaceAll(sanitizeText(value), '[sensitive]') : shown, text) : text,
  collapsed: ({ job, bytesSent, stdinClosed }) => ({ icon: '', title: displayName(job),
    summary: bytesSent === undefined ? undefined : `sent ${bytesSent} B`, meta: [...stdinClosed ? ['stdin closed'] : [], job.id] }),
  expanded: ({ bytesSent, stdinClosed }, args) => [{ label: args.keys ? 'keys' : args.paste !== undefined ? 'paste' : 'input',
    value: args.sensitive ? '[sensitive]' : args.keys ? args.keys.join(' ') : args.paste ?? args.input ?? '' },
    ...bytesSent !== undefined ? [{ label: 'bytesSent', value: String(bytesSent) }] : [],
    ...stdinClosed !== undefined ? [{ label: 'stdinClosed', value: String(stdinClosed) }] : []],
});
export const stopRenderers = toolRenderers<JobArgs, StopOutcome & JobDetails>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Job stop', summary: jobDisplayName(args.id) }),
  collapsed: data => ({ ...data.requested ? stateLine(data.state) : { icon: '', tone: undefined }, title: displayName(data.job),
    summary: data.requested ? data.state : 'already settled',
    meta: [{ text: `cleanup ${data.cleanup === 'managed_scope_confirmed' ? 'confirmed' : data.cleanup}`, tone: cleanupTone(data.cleanup) }, data.job.id] }),
  expanded: data => [...jobFields(data.job), { label: 'requested', value: String(data.requested) },
    { label: 'affected', value: data.affected.map(item => {
      const name = item.id === data.job.id ? displayName(data.job) : displayNameOf(item.id);
      return `${name}: ${item.state}${item.cleanup ? ` (cleanup ${item.cleanup})` : ''}`;
    }).join('\n') }],
});
