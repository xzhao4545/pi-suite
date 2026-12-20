import { fileSource, joinPage, readBounded, boundedText, READ_LIMITS, type PageText, type ReadPage, type ReadRequest } from '../runtime/read.ts';
import { ToolError } from '../runtime/errors.ts';
import { timeText, type DisplayClock } from '../ui/format.ts';
import { sanitizeText } from '../runtime/text.ts';
import type { JobReader } from './control.ts';
import type { InputRecord, JobSummary, Stream } from './types.ts';
import type { MonitorEvent } from './monitors/runtime.ts';
import { normalizeVisibleText } from './terminal/visible-text.ts';
import { passwordSafeSource } from './terminal/read.ts';

export function streamsOf(job: JobSummary): Stream[] {
  return [...job.mode === 'pty' ? ['output'] as const : ['stdout', 'stderr'] as const, 'input', ...job.monitor ? ['events'] as const : []];
}
function records(raw: string, stream: 'input' | 'events', clock: DisplayClock): PageText {
  return joinPage(raw.split('\n').map((line): PageText => {
    if (!line.trim()) return {text: line};
    let record: InputRecord | MonitorEvent;
    // Raw byte windows can begin or end inside a JSONL record. Leave fragments literal.
    try { record = JSON.parse(line); } catch { return {text: line}; }
    const stamp = clock(record.at, true);
    if (stream === 'events') {
      const event = record as MonitorEvent, prefix = `#${event.eventId} `;
      return {text: `${prefix}${stamp} ${event.triggerId} ${event.stream}: ${sanitizeText(event.lineOrDiff)}${event.detectorError ? ` · detector failed: ${event.detectorError}` : ''}`,
        times: [[prefix.length, prefix.length + stamp.length, event.at]]};
    }
    const input = record as InputRecord;
    return {text: `${stamp} ${input.source} ${input.kind} ${input.sensitive ? '[sensitive input sent]' : JSON.stringify(input.text ?? '')}`,
      times: [[0, stamp.length, input.at]]};
  }));
}
export function renderInput(raw: string, clock = timeText): string { return records(raw, 'input', clock).text; }

/** One log reader for tools, viewers and settlement previews; all offsets remain raw bytes. */
export async function readJobLog(manager: Pick<JobReader, 'logPath'>, job: JobSummary, requested: Stream | undefined, request: ReadRequest, clock = timeText): Promise<ReadPage & {stream: Stream}> {
  const stream = requested ?? (job.mode === 'pty' ? 'output' : 'stdout'), streams = streamsOf(job);
  if (!streams.includes(stream)) throw new ToolError('UNSUPPORTED_STREAM', `${job.id} has streams ${streams.join(', ')}`, job.id);
  const pty = job.mode === 'pty' && stream === 'output';
  const render = stream === 'input' || stream === 'events' ? (raw: string) => records(raw, stream, clock) : pty ? normalizeVisibleText : sanitizeText;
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
