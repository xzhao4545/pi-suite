import { open, type FileHandle } from 'node:fs/promises';
import { ToolError } from './errors.ts';

/**
 * Shared output reading for job logs and agent transcripts. Offsets are always raw source
 * bytes so pages and searches can be resumed exactly; rendering (ANSI removal, CR overwrite)
 * only changes the returned text.
 */
export type ReadSource = { size: number; read(offset: number, length: number): Promise<Buffer>; close(): Promise<void> };
export type ReadRequest = { offset?: number; limitBytes?: number; search?: string; context?: number; line?: number; lines?: number };
/** Positions in rendered JS strings, never file offsets. Only complete fields survive clipping. */
export type PageText = { text: string; times?: [start: number, end: number, at: string][] };
type Render = (raw: string) => string | PageText;
function rendered(render: Render, raw: string): PageText {
  const result = render(raw);
  return typeof result === 'string' ? { text: result } : result;
}
export function joinPage(parts: PageText[]): PageText {
  let position = 0;
  const times: NonNullable<PageText['times']> = [];
  for (const part of parts) {
    if (part.times) for (const [start, end, at] of part.times) times.push([position + start, position + end, at]);
    position += part.text.length + 1;
  }
  return { text: parts.map(part => part.text).join('\n'), ...times.length ? { times } : {} };
}
const clipped = '... [truncated]';
function prefixed(part: PageText, prefix: string, budget: number): PageText {
  const full = prefix + part.text, text = boundedText(full, budget);
  if (!part.times) return { text };
  const end = text.length - (text === full ? 0 : Math.min(budget, clipped.length));
  return { text, times: part.times.filter(([, to]) => prefix.length + to <= end)
    .map(([from, to, at]) => [prefix.length + from, prefix.length + to, at]) };
}
export type ReadPage = PageText & {
  offset: number; nextOffset: number; totalBytes: number; endOfStream: boolean;
  truncated?: { head: [number, number]; keys: [number, number][]; tail: [number, number]; omittedBytes: number; keyLines: number };
  matches?: number;
  /** Line numbers of the raw log (newline-separated); the total is unknown beyond READ_LIMITS.lineCountBytes. */
  firstLine?: number; lastLine?: number; totalLines?: number;
  /** Search line numbers count from the start offset because the lines before it were not counted. */
  relativeLines?: boolean;
};
export const READ_LIMITS = { defaultBytes: 4096, maxBytes: 65536, maxMatches: 50, defaultContext: 2, maxContext: 20, chunk: 65536,
  maxLines: 2000, lineCountBytes: 64 << 20 };
// Lines worth surfacing from an omitted middle section; matched case-insensitively.
const KEY_LINE = /\b(error|errors|fail(?:ed|ure|s)?|fatal|exception|traceback|panic|denied|not found|warn(?:ing)?|exit code|segmentation fault|assert(?:ion)?)\b/i;

export async function fileSource(path: string): Promise<ReadSource> {
  const file: FileHandle = await open(path, 'r');
  const size = (await file.stat()).size;
  return { size, async read(offset, length) {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    return buffer.subarray(0, bytesRead);
  }, close: () => file.close() };
}
export function textSource(text: string): ReadSource {
  const buffer = Buffer.from(text, 'utf8');
  return { size: buffer.length, read: async (offset, length) => buffer.subarray(offset, offset + length), close: async () => {} };
}

/** Byte length to cut at so a multi-byte UTF-8 character is never split at the end. */
function utf8End(buffer: Buffer, end: number): number {
  let lead = end - 1;
  while (lead > 0 && (buffer[lead] & 0xc0) === 0x80) lead--;
  const byte = buffer[lead];
  const length = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
  return lead + length > end ? lead : end;
}
function utf8Start(buffer: Buffer): number {
  let start = 0;
  while (start < Math.min(3, buffer.length) && (buffer[start] & 0xc0) === 0x80) start++;
  return start;
}
/** A rendered line can exceed its allocation; clip on UTF-8 boundaries and make that visible. */
export function boundedText(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  // UTF-8 needs at least one byte per UTF-16 code unit. Encoding only this prefix
  // avoids allocating a second full transcript just to return a small preview.
  const bytes = Buffer.from(text.slice(0, budget));
  const marker = clipped.slice(0, budget);
  return bytes.subarray(0, utf8End(bytes, budget - marker.length)).toString('utf8') + marker;
}
// Rendering can expand raw bytes (e.g. terminal padding). Keep the newest text
// rather than applying the prefix-oriented boundedText to a summary's tail.
function boundedTail(part: PageText, budget: number): PageText {
  const {text} = part;
  if (Buffer.byteLength(text) <= budget) return part;
  if (budget === 0) return {text: ''};
  const marker = '[…]\n', markerBytes = Buffer.byteLength(marker);
  const prefix = budget > markerBytes ? marker : '';
  const bytes = Buffer.from(text.slice(-budget));
  const suffix = bytes.subarray(bytes.length - budget + Buffer.byteLength(prefix));
  const kept = suffix.subarray(utf8Start(suffix)).toString('utf8'), removed = text.length - kept.length;
  return { text: prefix + kept, ...part.times ? { times: part.times.filter(([start]) => start >= removed)
    .map(([start, end, at]): [number, number, string] => [start - removed + prefix.length, end - removed + prefix.length, at]) } : {} };
}
/** Keep the same read mode and caller's limits when the model follows a continuation hint. */
export function readContinuation(request: ReadRequest, offset: number): ReadRequest {
  return { offset, search: request.search, context: request.context, limitBytes: request.limitBytes };
}
function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;
}
/**
 * Search and monitor trigger patterns: `/re/flags`, or a bare pattern matched case-insensitively.
 * Invalid caller input is a tool INVALID_ARGS error.
 */
export function compileSearch(search: string): RegExp {
  const literal = /^\/(.*)\/([a-z]*)$/s.exec(search);
  try { return literal ? new RegExp(literal[1], literal[2].replace('g', '')) : new RegExp(search, 'i'); }
  catch (error) { throw new ToolError('INVALID_ARGS', `Invalid search pattern: ${error instanceof Error ? error.message : String(error)}. Check the regex and flags.`); }
}

/** Newlines in a buffer. */
function newlinesIn(buffer: Buffer): number {
  let count = 0;
  for (let index = buffer.indexOf(10); index >= 0; index = buffer.indexOf(10, index + 1)) count++;
  return count;
}
/** Newlines in [from, to) of the raw log. */
async function countNewlines(source: ReadSource, from: number, to: number): Promise<number> {
  let count = 0;
  for (let position = from; position < to;) {
    const chunk = await source.read(position, Math.min(READ_LIMITS.chunk, to - position));
    if (!chunk.length) break;
    count += newlinesIn(chunk); position += chunk.length;
  }
  return count;
}
/** Position just after the count-th newline at or after from; the log size when there are fewer. */
async function skipLines(source: ReadSource, from: number, count: number): Promise<number> {
  if (count <= 0) return from;
  let remaining = count;
  for (let position = from; position < source.size;) {
    const chunk = await source.read(position, Math.min(READ_LIMITS.chunk, source.size - position));
    if (!chunk.length) break;
    for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, index + 1)) {
      if (--remaining === 0) return position + index + 1;
    }
    position += chunk.length;
  }
  return source.size;
}
/** Start of the last count lines; a final newline ends the last line instead of opening an empty one. */
async function lastLinesStart(source: ReadSource, count: number): Promise<number> {
  let end = source.size;
  if (end > 0 && (await source.read(end - 1, 1))[0] === 10) end--;
  for (let remaining = count; end > 0;) {
    const from = Math.max(0, end - READ_LIMITS.chunk), chunk = await source.read(from, end - from);
    if (!chunk.length) break;
    for (let index = chunk.lastIndexOf(10); index >= 0; index = index > 0 ? chunk.lastIndexOf(10, index - 1) : -1) {
      if (--remaining === 0) return from + index + 1;
    }
    end = from;
  }
  return 0;
}
/** Total lines of the raw log, unknown beyond READ_LIMITS.lineCountBytes. */
async function totalLines(source: ReadSource): Promise<number | undefined> {
  if (source.size > READ_LIMITS.lineCountBytes) return undefined;
  if (!source.size) return 0;
  const last = await source.read(source.size - 1, 1);
  return await countNewlines(source, 0, source.size) + (last[0] === 10 ? 0 : 1);
}
/**
 * Read by line: line counts from 1, or from the end when negative. offset then moves forward from the
 * start of that line in raw bytes. Lines are the newline-separated lines of the raw log, before rendering.
 */
async function readLines(source: ReadSource, request: ReadRequest, render: Render, limit: number): Promise<ReadPage> {
  const line = request.line!, size = source.size;
  if (!Number.isInteger(line) || line === 0) throw new ToolError('INVALID_ARGS', 'line starts at 1; use a negative line to count from the end, e.g. -50 for the last 50 lines.');
  const total = await totalLines(source);
  const start = line > 0 ? await skipLines(source, 0, line - 1) : await lastLinesStart(source, -line);
  const startLine = line > 0 ? line : total === undefined ? undefined : Math.max(1, total + line + 1);
  const from = Math.min(start + (request.offset ?? 0), size);
  const preceding = startLine === undefined ? undefined : startLine - 1 + await countNewlines(source, start, from);
  if (request.search !== undefined) return { ...await search(source, request, render, limit, from, preceding), totalLines: total };
  if (from >= size) {
    return { text: size ? `Nothing to read there: the log has ${total ?? 'an unknown number of'} lines` : '', offset: size, nextOffset: size,
      totalBytes: size, endOfStream: true, totalLines: total };
  }
  const stop = request.lines === undefined ? size : Math.max(from, await skipLines(source, start, request.lines));
  let begin = from;
  if (line < 0 && request.lines === undefined && request.offset === undefined && stop - begin > limit) {
    // Too long for limitBytes: keep the newest lines, starting on a line boundary.
    const probe = await source.read(stop - limit, limit), newline = probe.indexOf(10);
    begin = newline >= 0 && newline + 1 < probe.length ? stop - limit + newline + 1 : stop - limit;
  }
  const length = Math.min(limit, stop - begin), buffer = await source.read(begin, length + 3);
  // A start inside a character moves to the next boundary; a snapshot may end inside one.
  const first = utf8Start(buffer), end = utf8End(buffer, Math.min(length, buffer.length)), used = Math.max(first, end);
  const raw = buffer.subarray(first, used), nextOffset = begin + used;
  const firstLine = startLine === undefined ? undefined : startLine + await countNewlines(source, start, begin + first);
  const lastLine = firstLine === undefined || !raw.length ? undefined : firstLine + newlinesIn(raw) - (raw[raw.length - 1] === 10 ? 1 : 0);
  return { ...rendered(render, raw.toString('utf8')), offset: begin + first, nextOffset, totalBytes: size, endOfStream: nextOffset >= stop,
    firstLine, lastLine, totalLines: total };
}
/** Header suffix: line range, an omitted middle, and whether the match count is complete. */
export function pageNote(page: ReadPage): string {
  const parts: string[] = [];
  if (page.firstLine !== undefined && page.lastLine !== undefined) parts.push(`lines ${page.firstLine}-${page.lastLine}${page.totalLines !== undefined ? ` of ${page.totalLines}` : ''}`);
  else if (page.totalLines !== undefined) parts.push(`${page.totalLines} lines`);
  if (page.truncated) parts.push(`middle omitted ${formatBytes(page.truncated.omittedBytes)}`);
  if (page.matches !== undefined) parts.push(`${page.matches}${page.endOfStream ? '' : '+'} matches${page.relativeLines ? ', line numbers count from offset' : ''}`);
  return parts.map(part => ` · ${part}`).join('');
}

/** Streams complete lines with their starting byte offsets from [from, to). */
async function* lines(source: ReadSource, from: number, to: number): AsyncGenerator<{ offset: number; bytes: Buffer }> {
  let pending: Buffer[] = [], pendingBytes = 0, pendingAt = from;
  for (let position = from; position < to;) {
    const chunk = await source.read(position, Math.min(READ_LIMITS.chunk, to - position));
    if (!chunk.length) break;
    position += chunk.length;
    let start = 0;
    for (let index = chunk.indexOf(10); index >= 0; index = chunk.indexOf(10, start)) {
      const fragment = chunk.subarray(start, index);
      // Complete JS regexes need the whole logical line. Join once at its end;
      // copying and scanning the accumulated prefix on every chunk is quadratic.
      const bytes = pendingBytes ? Buffer.concat([...pending, fragment], pendingBytes + fragment.length) : fragment;
      pending = []; pendingBytes = 0;
      yield { offset: pendingAt, bytes };
      start = index + 1;
      pendingAt = position - chunk.length + start;
    }
    if (start < chunk.length) { pending.push(chunk.subarray(start)); pendingBytes += chunk.length - start; }
  }
  if (pendingBytes) yield { offset: pendingAt, bytes: pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes) };
}

export async function readBounded(source: ReadSource, request: ReadRequest, render: Render): Promise<ReadPage> {
  const limit = request.limitBytes ?? READ_LIMITS.defaultBytes;
  const size = source.size;
  if (request.line !== undefined) return readLines(source, request, render, limit);
  if (request.search !== undefined) {
    const from = Math.min(request.offset ?? 0, size);
    return search(source, request, render, limit, from, from <= READ_LIMITS.lineCountBytes ? await countNewlines(source, 0, from) : undefined);
  }
  if (request.offset !== undefined) {
    const offset = Math.min(request.offset, size);
    const buffer = await source.read(offset, limit + 3);
    // The snapshot may end while a live writer is part-way through a UTF-8 character.
    // Leave those bytes for the next page rather than emitting a replacement character.
    const start = utf8Start(buffer), end = utf8End(buffer, Math.min(limit, buffer.length));
    const nextOffset = offset + Math.max(start, end);
    return { ...rendered(render, buffer.subarray(start, Math.max(start, end)).toString('utf8')), offset: offset + start, nextOffset, totalBytes: size, endOfStream: nextOffset >= size };
  }
  if (size <= limit) {
    const buffer = await source.read(0, size);
    return { ...boundedTail(rendered(render, buffer.toString('utf8')), limit), offset: 0, nextOffset: size, totalBytes: size, endOfStream: true };
  }
  // Smart default: align the head and tail to lines, then give the middle what is left after formatting.
  const headBuffer = await source.read(0, Math.floor(limit * 0.2));
  const headEnd = headBuffer.lastIndexOf(10) + 1 || utf8End(headBuffer, headBuffer.length);
  const top = rendered(render, headBuffer.subarray(0, headEnd).toString('utf8'));
  const head = prefixed({...top, text: top.text.replace(/\n$/, '')}, '', headEnd);
  const headBytes = Buffer.byteLength(head.text), tailBudget = Math.floor(limit * 0.5);
  const marker = (end: number, count: number, omitted = formatBytes(end - headEnd)) =>
    `[… ${omitted} omitted (bytes ${headEnd}–${end}), ${count} matching lines; use offset or search …]`;
  // Offsets and match counts cannot exceed size. Just below 1 MiB the formatted
  // byte count may be longer than it is in MiB, so bound both representations.
  const maxOmitted = [formatBytes(size), formatBytes(Math.min(size, (1 << 20) - 1))];
  const shortMarker = '[…]', shortBytes = Buffer.byteLength(shortMarker) + 2;
  const markerBudget = (count: number) => {
    const bytes = Math.max(...maxOmitted.map(omitted => Buffer.byteLength(marker(size, count, omitted)))) + 2;
    const available = limit - headBytes - tailBudget;
    return bytes <= available ? { bytes, detailed: true } : { bytes: Math.min(available, shortBytes), detailed: false };
  };
  const readTail = async (budget: number) => {
    const raw = await source.read(size - budget, budget), newline = raw.indexOf(10);
    const cut = newline >= 0 && newline + 1 < raw.length ? newline + 1 : utf8Start(raw);
    return { start: size - budget + cut, raw: raw.subarray(cut) };
  };
  let tail = await readTail(tailBudget), omission = markerBudget(size);
  const gap = '  …', keysEnd = '[… end of matching lines …]';
  const keyBudget = limit - headBytes - tail.raw.length - omission.bytes - Buffer.byteLength(`${gap}\n${keysEnd}\n`);
  const allocation = Math.floor(keyBudget / 2) - 1, contextBudget = Math.floor(allocation / 4);
  // Each key line carries its adjacent lines for context. Keep the earliest blocks within half
  // of the budget and a rolling window of the latest blocks in the rest.
  type Line = PageText & { start: number; end: number };
  type Block = PageText & { bytes: number; range: [number, number] };
  const first: Block[] = [], recent: Block[] = [];
  let keyLines = 0, firstBytes = 0, recentBytes = 0, previous: Line | undefined;
  let pending: { before?: Line; match: Line } | undefined;
  const collect = (before: Line | undefined, match: Line, after?: Line) => {
    const preceding = before && prefixed(before, '  ', contextBudget);
    const following = after && prefixed(after, '  ', contextBudget);
    // The match retains half the block even when both context lines exceed the budget.
    const used = [preceding, following].reduce((bytes, part) => bytes + (part ? Buffer.byteLength(part.text) + 1 : 0), 0);
    const body = joinPage([preceding, prefixed(match, '> ', allocation - used), following].filter(part => part !== undefined));
    const block: Block = { ...body, bytes: Buffer.byteLength(body.text) + 1, range: [before?.start ?? match.start, after?.end ?? match.end] };
    if (!recent.length && firstBytes + block.bytes <= keyBudget / 2) { first.push(block); firstBytes += block.bytes; }
    else {
      recent.push(block); recentBytes += block.bytes;
      while (recent.length > 1 && recentBytes > keyBudget - firstBytes) recentBytes -= recent.shift()!.bytes;
    }
  };
  for await (const line of lines(source, headEnd, tail.start)) {
    const part = rendered(render, line.bytes.toString('utf8')), matched = KEY_LINE.test(part.text);
    if (matched) keyLines++;
    if (allocation < 4) continue; // No room for a match prefix and context separators.
    // Match against the complete line, then retain only what can reach the page.
    const current = { ...prefixed(part, '', keyBudget), start: line.offset, end: Math.min(tail.start, line.offset + line.bytes.length + 1) };
    if (pending) collect(pending.before, pending.match, current);
    pending = matched ? { before: previous, match: current } : undefined;
    previous = current;
  }
  if (pending) collect(pending.before, pending.match);
  const keys = [...first, ...recent];
  if (keyLines === 0) {
    // Nothing to show from the middle: its share goes to the tail, where a failure usually ends.
    omission = markerBudget(keyLines);
    const wide = limit - headBytes - omission.bytes;
    // Rendering may shrink the head, but the wider tail must not overlap its raw range.
    tail = await readTail(Math.min(wide, size - headEnd));
  }
  const omitted = tail.start - headEnd;
  const note = omission.detailed ? marker(tail.start, keyLines) : omission.bytes === shortBytes ? shortMarker : '';
  const body = joinPage([head, {text: note}, ...first, ...(keys.length && keyLines > keys.length ? [{text: gap}] : []),
    ...recent, ...(keys.length ? [{text: keysEnd}] : []), boundedTail(rendered(render, tail.raw.toString('utf8')), tail.raw.length)]
    .filter(part => part.text));
  return { ...body, offset: 0, nextOffset: size, totalBytes: size, endOfStream: true,
    truncated: { head: [0, headEnd], keys: keys.map(item => item.range), tail: [tail.start, size], omittedBytes: omitted, keyLines } };
}

/** Line numbers are absolute (base = lines before from) unless that count is unknown; matched lines also show their byte offset for resuming. */
async function search(source: ReadSource, request: ReadRequest, render: Render, limit: number, from: number, base: number | undefined): Promise<ReadPage> {
  const pattern = compileSearch(request.search!);
  const context = Math.min(request.context ?? READ_LIMITS.defaultContext, READ_LIMITS.maxContext);
  const out: PageText[] = [], before: PageText[] = [];
  let matches = 0, lineNumber = base ?? 0, after = 0, bytes = 0, nextOffset = source.size, lastPrinted = -1;
  const append = (prefix: string, part: PageText, allocation = limit - bytes) => {
    const separator = Number(out.length > 0);
    const line = prefixed(part, prefix, Math.max(0, Math.min(allocation, limit - bytes - separator)));
    out.push(line); bytes += Buffer.byteLength(line.text) + separator;
  };
  for await (const line of lines(source, from, source.size)) {
    // Count serialized context and prefixes too; resume at the first unprocessed raw line.
    if (out.length && limit - bytes < 32) { nextOffset = line.offset; break; }
    lineNumber++;
    const part = rendered(render, line.bytes.toString('utf8'));
    pattern.lastIndex = 0;
    let matched: boolean;
    try { matched = pattern.test(part.text); }
    catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // V8 can exhaust its regex stack on large Unicode lines. A partial match
      // would be misleading; fail the search and leave raw pagination available.
      throw new ToolError('REGEX_RESOURCE_LIMIT', `JavaScript regex could not evaluate the ${line.bytes.length}-byte line at offset ${line.offset}: ${error.message}; read with offset or use a simpler search pattern`);
    }
    if (matched) {
      if (matches >= READ_LIMITS.maxMatches || bytes >= limit) { nextOffset = line.offset; break; }
      matches++;
      if (lastPrinted >= 0 && lineNumber - before.length > lastPrinted + 1) append('', {text: '--'});
      for (const [index, item] of before.entries()) append(`${lineNumber - before.length + index}  `, item,
        Math.floor((limit - bytes) / (before.length - index + 1)));
      append(`${lineNumber}@${line.offset}> `, part);
      before.length = 0; after = context; lastPrinted = lineNumber;
    } else if (after > 0) { append(`${lineNumber}  `, part); after--; lastPrinted = lineNumber; }
    else { before.push(prefixed(part, '', limit)); if (before.length > context) before.shift(); }
  }
  const body = joinPage(out);
  return { ...body, text: body.text || boundedText(`No lines match ${request.search}`, limit), offset: from, nextOffset, totalBytes: source.size,
    endOfStream: nextOffset >= source.size, matches, relativeLines: base === undefined ? true : undefined };
}
