import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ToolExecutionComponent } from '@earendil-works/pi-coding-agent';
import { terminal } from '../support/terminal.ts';
import { displayTimeZone, setDisplayTimeZone, timeText } from '../../src/ui/format.ts';
import { paginate } from '../../src/runtime/tools.ts';
import { loadConfig } from '../../src/runtime/config.ts';
import { writeConfigFields } from '../../src/runtime/config-fields.ts';
import { goalDetails } from '../../src/goal/presentation.ts';
import { startRenderers } from '../../src/agents/render.ts';
import { scheduleText } from '../../src/agents/schedules/format.ts';
import { nextOccurrence, parseSchedule } from '../../src/agents/schedules/parse.ts';
import { readJobLog } from '../../src/jobs/output.ts';
import type { JobSummary } from '../../src/jobs/types.ts';

const at = '2025-01-01T18:15:02.007Z';
const local = '2025-01-02 00:00:02 UTC+05:45';

test('display zone defaults to Pi local, validates reads and settings edits, and distinguishes repeated hours', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-zone-')), tz = process.env.TZ;
  t.after(() => { setDisplayTimeZone(); rmSync(dir, { recursive: true }); });
  assert.equal(displayTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  const edit = (value: string) => writeConfigFields(dir, [{path: ['ui', 'timeZone'], value}], dir);
  await edit('America/New_York');
  await assert.rejects(edit('+05:45'), /ui.timeZone/);
  setDisplayTimeZone(loadConfig(dir, dir).ui.timeZone);
  assert.equal(timeText('2025-11-02T05:30:00Z'), '2025-11-02 01:30:00 UTC-04:00');
  assert.equal(timeText('2025-11-02T06:30:00Z'), '2025-11-02 01:30:00 UTC-05:00');
  writeFileSync(join(dir, 'pi-suite.json'), JSON.stringify({ui: {timeZone: 'Not/AZone'}}));
  assert.throws(() => loadConfig(dir, dir), /ui.timeZone.*Not\/AZone/);
  const records = ['2025-11-02T05:45:00Z', '2025-11-02T06:15:00Z'].map((createdAt, i) => ({id: String(i), createdAt}));
  const first = paginate(records, row => row, undefined, 1);
  assert.equal(timeText(first.page[0].createdAt), '2025-11-02 01:15:00 UTC-05:00');
  assert.equal(Buffer.from(first.nextCursor!, 'base64url').toString(), '2025-11-02T06:15:00Z|1');
  assert.equal(paginate(records, row => row, first.nextCursor, 1).page[0].id, '0');
  assert.equal(process.env.TZ, tz);
});

test('goal and schedule cards use the display zone on replay without changing rules, deadlines or prompt text', t => {
  t.after(() => setDisplayTimeZone());
  const cron = parseSchedule('0 0 9 * * *'), next = nextOccurrence(cron, Date.parse(at));
  setDisplayTimeZone('Asia/Kathmandu');
  const goal = goalDetails({ id: 'g', revision: 1, text: at, status: 'active', automatic: true, turns: 0, usedTokens: 0,
    elapsedMs: 0, progress: '', waiting: 'jobs', resumeAt: Date.parse(at) }, 'waiting_jobs', 0);
  assert.ok(goal.includes(`until ${local}`)); assert.ok(goal.includes(at));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(scheduleText(cron.schedule, 'cron'), cron.schedule + (zone === displayTimeZone() ? '' : ` (${zone})`));
  assert.equal(nextOccurrence(cron, Date.parse(at)), next);
  assert.equal(scheduleText('5m', 'interval'), '5m');
  const schedule = { id: 'schedule_12345678', schedule: at, scheduleType: 'once', createdAt: at, nextRun: at, request: { type: 'test', prompt: at } };
  const replay = () => {
    const card = new ToolExecutionComponent('agent_start', 'start', {schedule: at}, {}, startRenderers, terminal(), process.cwd());
    card.updateResult({ content: [{type: 'text', text: at}], details: {schedule}, isError: false });
    card.setExpanded(true);
    return stripVTControlCharacters(card.render(160).join('\n'));
  };
  const shown = replay();
  assert.ok(shown.includes(`next ${local}`)); assert.ok(shown.includes(`schedule: ${local}`));
  assert.ok(shown.includes(`request.prompt: ${at}`));
  setDisplayTimeZone('UTC');
  assert.ok(replay().includes('next 2025-01-01 18:15:02 UTC+00:00'));
  assert.equal(schedule.nextRun, at);
});

test('structured log pages retain milliseconds, raw byte offsets and literal user and detector text', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-log-')), file = join(dir, 'log');
  t.after(() => { setDisplayTimeZone(); rmSync(dir, { recursive: true }); });
  setDisplayTimeZone('Asia/Kathmandu');
  const job = { mode: 'pipe', monitor: {} } as JobSummary, reader = { logPath: () => file };
  const input = JSON.stringify({at, source: 'user', kind: 'text', text: `你好 ${at}`}) + '\n';
  const event = JSON.stringify({at, eventId: 1, triggerId: 't', stream: 'stdout', lineOrDiff: at, detectorError: at}) + '\n';
  writeFileSync(file, input + event);
  const page = await readJobLog(reader, job, 'input', {line: 1, lines: 1});
  assert.equal(page.nextOffset, Buffer.byteLength(input));
  assert.equal(page.text, `2025-01-02 00:00:02.007 UTC+05:45 user text "你好 ${at}"\n`);
  const tail = await readJobLog(reader, job, 'events', {offset: page.nextOffset});
  assert.equal(tail.text, `#1 2025-01-02 00:00:02.007 UTC+05:45 t stdout: ${at} · detector failed: ${at}\n`);
  assert.equal(tail.nextOffset, Buffer.byteLength(input + event));
  assert.equal((await readJobLog(reader, job, 'stdout', {})).text, input + event);
  assert.equal(readFileSync(file, 'utf8'), input + event);
});
