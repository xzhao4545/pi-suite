import { fileSource, readBounded, boundedText, READ_LIMITS, type ReadPage, type ReadRequest } from '../runtime/read.ts';
import { ToolError } from '../runtime/errors.ts';
import { timeText } from '../ui/format.ts';
import { sanitizeText } from '../runtime/text.ts';
import type { JobReader } from './control.ts';
import type { InputRecord, JobSummary, Stream } from './types.ts';
import type { MonitorEvent } from './monitors/runtime.ts';
import { normalizeVisibleText } from './terminal/visible-text.ts';
import { passwordSafeSource } from './terminal/read.ts';

export function streamsOf(job: JobSummary): Stream[] {
  return [...job.mode === 'pty' ? ['output'] as const : ['stdout', 'stderr'] as const, 'input', ...job.monitor ? ['events'] as const : []];
}
function renderEvents(raw: string): string {
  return raw.split('\n').map(line => {
    if (!line.trim()) return line;
    let event: MonitorEvent;
    try { event = JSON.parse(line); } catch { return line; }
    return `#${event.eventId} ${timeText(event.at, true)} ${event.triggerId} ${event.stream}: ${sanitizeText(event.lineOrDiff)}${event.detectorError ? ` · detector failed: ${event.detectorError}` : ''}`;
  }).join('\n');
}
export function renderInput(raw: string): string {
  return raw.split('\n').map(line => {
    if (!line.trim()) return line;
    let record: InputRecord;
    try { record = JSON.parse(line); } catch { return line; }
    return `${timeText(record.at, true)} ${record.source} ${record.kind} ${record.sensitive ? '[sensitive input sent]' : JSON.stringify(record.text ?? '')}`;
  }).join('\n');
}

/** One log reader for tools, viewers and settlement previews; all offsets remain raw bytes. */
export async function readJobLog(manager: Pick<JobReader, 'logPath'>, job: JobSummary, requested: Stream | undefined, request: ReadRequest): Promise<ReadPage & {stream: Stream}> {
  const stream = requested ?? (job.mode === 'pty' ? 'output' : 'stdout'), streams = streamsOf(job);
  if (!streams.includes(stream)) throw new ToolError('UNSUPPORTED_STREAM', `${job.id} has streams ${streams.join(', ')}`, job.id);
  const pty = job.mode === 'pty' && stream === 'output';
  const render = stream === 'input' ? renderInput : stream === 'events' ? renderEvents : pty ? normalizeVisibleText : sanitizeText;
  const raw = await fileSource(manager.logPath(job, stream)), source = pty ? passwordSafeSource(raw) : raw;
  try {
    const page = await readBounded(source, request, render);
    const note = pty && job.fullScreen ? '[Full-screen terminal output; this text log may not match the screen. The user can view the screen in /jobs.]\n' : '';
    const budget = request.limitBytes ?? READ_LIMITS.defaultBytes;
    return {...page, text: note + (pty ? boundedText(page.text, budget) : page.text), stream};
  } finally { await source.close(); }
}

const PREVIEW_BYTES = 2048, PREVIEW_SECONDARY = 512;
/**
 * Collected before publishing the terminal state, so one boundary gets the complete notice.
 * A failed, signalled or stopped pipe job leads with stderr, otherwise stdout leads. The other
 * stream gets a small share and the leader takes what it leaves, so one empty stream wastes nothing.
 */
export async function outputPreview(manager: Pick<JobReader, 'logPath'>, job: JobSummary): Promise<string> {
  if (job.mode === 'pty') {
    const page = await readJobLog(manager, job, 'output', {limitBytes: PREVIEW_BYTES});
    return boundedText(page.text.trim() ? `output:\n${page.text}` : '', PREVIEW_BYTES);
  }
  const failed = job.exitCode !== 0 || !!job.signal || !!job.stopReason;
  const [lead, other]: Stream[] = failed ? ['stderr', 'stdout'] : ['stdout', 'stderr'];
  const second = await readJobLog(manager, job, other, {limitBytes: PREVIEW_SECONDARY});
  const secondText = second.text.trim() ? `${other}:\n${second.text}` : undefined;
  const label = `${lead}:\n`;
  const room = PREVIEW_BYTES - Buffer.byteLength(label) - (secondText === undefined ? 0 : Buffer.byteLength(secondText) + 1);
  const first = await readJobLog(manager, job, lead, {limitBytes: room});
  const firstText = first.text.trim() ? label + first.text : undefined;
  const ordered = lead === 'stdout' ? [firstText, secondText] : [secondText, firstText];
  return ordered.filter(part => part !== undefined).join('\n');
}
