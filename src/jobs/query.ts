import { paginate } from '../runtime/tools.ts';
import { boundedText } from '../runtime/read.ts';
import { bucket } from './state.ts';
import type { JobReader } from './control.ts';
import { isWorkflowGate, type JobSummary, type Workspace } from './types.ts';
import { displayName, summaryLine } from './index.ts';
import { elapsedText, timeText as localTime } from '../ui/format.ts';
import { field, outputRow, part, plainDetailLines, section, statePart, type StructuredDetails } from '../ui/structured-details.ts';
export { readJobLog, renderInput, streamsOf } from './output.ts';

/** Filters shared by job_list and /jobs: same buckets and session scope as the status count. */
export type ListState = 'active' | 'finished' | 'all';
export type ListScope = 'session' | 'workspace';
export interface ListQuery { state: ListState; scope: ListScope; sessionId: string; cursor?: string; limit: number; budgetBytes?: number }
export interface ListRow { job: JobSummary; live: boolean; unsettled: boolean }
export interface ListResult { rows: ListRow[]; nextCursor?: string; errors: string[] }
export interface SessionScope { jobs(): JobSummary[]; visible(job: JobSummary): boolean }

export function selectJobRows(jobs: { job: JobSummary; live: boolean }[], query: Pick<ListQuery, 'scope' | 'state' | 'sessionId'>, session?: SessionScope): ListRow[] {
  const merged = new Map(jobs.map(row => [row.job.id, row]));
  // Storage yields to lifecycle changes; use current owned views when merging live jobs.
  if (query.scope === 'session') for (const job of session?.jobs() ?? []) merged.set(job.id, {job, live: true});
  return [...merged.values()].map(({ job, live }) => ({ job, live, unsettled: bucket(job, live) === 'unsettled' }))
    .filter(row => !isWorkflowGate(row.job) && (query.scope === 'workspace' || (session ? session.visible(row.job) : row.job.ownerSessionId === query.sessionId)) &&
      (query.state === 'all' || bucket(row.job, row.live) === query.state));
}
export async function listJobs(manager: JobReader, workspace: Workspace, query: ListQuery, session?: SessionScope): Promise<ListResult> {
  const { jobs, errors } = await manager.list(workspace);
  const { page, nextCursor } = paginate(selectJobRows(jobs, query, session), row => row.job, query.cursor, query.limit,
    { budgetBytes: query.budgetBytes, size: row => Buffer.byteLength(summaryLine(row.job) + boundedText(displayName(row.job), 200) + (row.job.error ?? '')) + 80 });
  return { rows: page, nextCursor, errors };
}
/** Share the fields, but keep viewer presentation separate from the model-visible receipt. */
export function jobDetailView(job: JobSummary, fullCommand = false, surface: 'receipt' | 'viewer' | 'preview' = 'receipt', timeText = localTime): StructuredDetails {
  const viewer = surface === 'viewer';
  const timestamp = (value: string) => surface === 'receipt' ? value : timeText(value);
  const label = (display: string, receipt: string) => viewer ? display : receipt;
  const command = !fullCommand && job.command.length > 2000 ? `${job.command.slice(0, 2000)}… [${job.command.length} chars]` : job.command;
  const {cleanup} = job;
  const exit = job.exitCode ?? job.signal;
  return {rows: [
    field(label('Name:', 'name:'), part(displayName(job), 'heading')), field(label('CWD:', 'cwd:'), part(job.cwd, 'meta')),
    field(label('Mode:', 'mode:'), job.mode), field(label('State:', 'state:'), statePart(job.state)),
    field(label('Runtime:', 'runtime:'), job.elapsedMs === undefined ? 'not started'
      : part(viewer ? elapsedText(job.elapsedMs) : `${(job.elapsedMs / 1000).toFixed(1)}s`, 'number')), null,
    field(label('Command:', 'command:'), command), null,
    field(label('Created:', 'created'), part(timestamp(job.createdAt), 'meta'),
      ...(!viewer && job.startedAt ? [part(' · started ', 'label'), part(timestamp(job.startedAt), 'meta')] : []),
      ...(!viewer && job.endedAt ? [part(' · ended ', 'label'), part(timestamp(job.endedAt), 'meta')] : [])),
    viewer && job.startedAt ? field('Started:', part(timeText(job.startedAt), 'meta')) : undefined,
    viewer && job.endedAt ? field('Ended:', part(timeText(job.endedAt), 'meta')) : undefined,
    job.exitCode !== null || job.signal ? field(label('Exit:', 'exit:'), part(`${exit}`, typeof exit === 'number' ? 'number' : undefined)) : undefined,
    job.timeoutMs ? field(label('Timeout:', 'timeoutMs:'), part(viewer ? `${job.timeoutMs}ms` : job.timeoutMs, 'number')) : undefined,
    job.handsFree ? field(label('Supervision:', 'supervision:'), job.handsFree.config.mode, part(' · updates ', 'label'), part(job.handsFree.updates, 'number'),
      part(' · output budget ', 'label'), part(`${job.handsFree.totalCharsSent}/${job.handsFree.config.maxTotalChars} chars`, 'number')) : undefined,
    field(label('Cleanup:', 'cleanup:'), statePart(cleanup.state, cleanup.state === 'pending' ? 'cleanup pending' : cleanup.state === 'unconfirmed' ? 'cleanup unconfirmed' : 'completed'),
      ...(cleanup.error ? [part(` (${cleanup.error})`, 'error')] : [])),
    ...(job.error ? [null, field(label('Error:', 'error:'), part(job.error, 'error'))] : []), null,
    job.taskId ? field(label('Task:', 'task:'), part(job.taskId, 'id'),
      ...(!viewer ? [part(' · source generation: ', 'label'), part(job.taskGeneration ?? 'unavailable (legacy link expired)', 'id')] : [])) : undefined,
    job.creator ? field(label('Created by:', 'created by'), part(`${job.creator.agentId ?? job.creator.workflowId}`, 'id'), part(' '), part(job.creator.runId, 'id')) : undefined,
    ...(viewer && job.outputPreview !== undefined ? [section('Output:'), outputRow(job.outputPreview)] : []),
  ]};
}
export const jobDetail = (job: JobSummary, fullCommand = false): string[] => plainDetailLines(jobDetailView(job, fullCommand));

export function jobViewerDetails(job: JobSummary, live = true, clock = localTime): StructuredDetails {
  return {rows: [field('ID:', part(job.id, 'id')), ...jobDetailView(job, true, 'viewer', clock).rows,
    live ? undefined : [part('history only: not controlled by this Pi process', 'meta')]]};
}
