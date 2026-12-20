import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ToolExecutionComponent, type ExtensionAPI, type ToolRenderers } from '@earendil-works/pi-coding-agent';
import { terminal } from '../support/terminal.ts';
import { displayClock } from '../../src/ui/format.ts';
import { host } from '../support/host.ts';
import { registerSuiteRenderers } from '../../src/runtime/renderers.ts';
import { paginate } from '../../src/runtime/tools.ts';
import { loadConfig } from '../../src/runtime/config.ts';
import { writeConfigFields } from '../../src/runtime/config-fields.ts';
import { goalDetails } from '../../src/goal/presentation.ts';
import { startFor } from '../../src/agents/render.ts';
import { scheduleText } from '../../src/agents/schedules/format.ts';
import { nextOccurrence, parseSchedule } from '../../src/agents/schedules/parse.ts';
import { readJobLog } from '../../src/jobs/output.ts';
import { logPageText } from '../../src/jobs/render.ts';
import type { JobSummary } from '../../src/jobs/types.ts';

const at = '2025-01-01T18:15:02.007Z';
const local = '2025-01-02 00:00:02 UTC+05:45';
const kathmandu = displayClock('Asia/Kathmandu'), utc = displayClock('UTC');

test('display zone defaults to Pi local, validates reads and settings edits, and distinguishes repeated hours', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-zone-')), tz = process.env.TZ;
  t.after(() => rmSync(dir, { recursive: true }));
  assert.equal(displayClock().timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const edit = (value: string) => writeConfigFields(dir, [{path: ['ui', 'timeZone'], value}], dir);
  await edit('America/New_York');
  await assert.rejects(edit('+05:45'), /ui.timeZone/);
  const timeText = displayClock(loadConfig(dir, dir).ui.timeZone);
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

test('goal and schedule cards use the display zone on replay without changing rules, deadlines or prompt text', () => {
  const cron = parseSchedule('0 0 9 * * *'), next = nextOccurrence(cron, Date.parse(at));
  const goal = goalDetails({ id: 'g', revision: 1, text: at, status: 'active', automatic: true, turns: 0, usedTokens: 0,
    elapsedMs: 0, progress: '', waiting: 'jobs', resumeAt: Date.parse(at) }, 'waiting_jobs', 0, kathmandu);
  assert.ok(goal.includes(`until ${local}`)); assert.ok(goal.includes(at));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(scheduleText(cron.schedule, 'cron', kathmandu), cron.schedule + (zone === kathmandu.timeZone ? '' : ` (${zone})`));
  assert.equal(nextOccurrence(cron, Date.parse(at)), next);
  assert.equal(scheduleText('5m', 'interval'), '5m');
  const schedule = { id: 'schedule_12345678', schedule: at, scheduleType: 'once', createdAt: at, nextRun: at, request: { type: 'test', prompt: at } };
  const replay = (startRenderers: ToolRenderers) => {
    const card = new ToolExecutionComponent('agent_start', 'start', {schedule: at}, {}, startRenderers, terminal(), process.cwd());
    card.updateResult({ content: [{type: 'text', text: at}], details: {schedule}, isError: false });
    card.setExpanded(true);
    return stripVTControlCharacters(card.render(160).join('\n'));
  };
  const shown = replay(startFor(kathmandu));
  assert.ok(shown.includes(`next ${local}`)); assert.ok(shown.includes(`schedule: ${local}`));
  assert.ok(shown.includes(`request.prompt: ${at}`));
  assert.ok(replay(startFor(utc)).includes('next 2025-01-01 18:15:02 UTC+00:00'));
  assert.equal(schedule.nextRun, at);
});

test('structured log pages retain milliseconds, raw byte offsets and literal user and detector text', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-log-')), file = join(dir, 'log');
  t.after(() => rmSync(dir, { recursive: true }));
  const job = { mode: 'pipe', monitor: {} } as JobSummary, reader = { logPath: () => file };
  const input = JSON.stringify({at, source: 'user', kind: 'text', text: `你好 ${at}`}) + '\n';
  const event = JSON.stringify({at, eventId: 1, triggerId: 't', stream: 'stdout', lineOrDiff: at, detectorError: at}) + '\n';
  writeFileSync(file, input + event);
  const page = await readJobLog(reader, job, 'input', {line: 1, lines: 1}, kathmandu);
  assert.equal(page.nextOffset, Buffer.byteLength(input));
  assert.equal(page.text, `2025-01-02 00:00:02.007 UTC+05:45 user text "你好 ${at}"\n`);
  const tail = await readJobLog(reader, job, 'events', {offset: page.nextOffset}, kathmandu);
  assert.equal(tail.text, `#1 2025-01-02 00:00:02.007 UTC+05:45 t stdout: ${at} · detector failed: ${at}\n`);
  assert.equal(tail.nextOffset, Buffer.byteLength(input + event));
  assert.equal((await readJobLog(reader, job, 'stdout', {})).text, input + event);
  assert.equal(logPageText(page, utc), `2025-01-01 18:15:02.007 UTC+00:00 user text "你好 ${at}"\n`);
  assert.equal(logPageText(tail, utc), `#1 2025-01-01 18:15:02.007 UTC+00:00 t stdout: ${at} · detector failed: ${at}\n`);
  assert.equal(readFileSync(file, 'utf8'), input + event);
});

test('interleaved SDK hosts, pre-bind history and child registries replay only generated log timestamps', async t => {
  const base = mkdtempSync(join(tmpdir(), 'suite-hosts-')), originalTZ = process.env.TZ;
  const root = (zone: string) => {
    const dir = mkdtempSync(join(base, 'host-'));
    mkdirSync(join(dir, '.pi'));
    writeFileSync(join(dir, '.pi', 'pi-suite.json'), JSON.stringify({ ui: { timeZone: zone } }));
    return dir;
  };
  const east = root('Asia/Kathmandu'), west = root('UTC'), file = join(base, 'log');
  const before = process.env.PI_CODING_AGENT_DIR;
  const hosts: Awaited<ReturnType<typeof host>>[] = [];
  t.after(async () => {
    for (const h of hosts.reverse()) await h.dispose();
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = before;
    rmSync(base, {recursive: true});
  });
  const stamp = kathmandu(at, true), literal = `你好 ${stamp}\n#1 ${stamp} t stdout: ${at}`;
  const event = (id: number) => JSON.stringify({at, eventId: id, triggerId: 't', stream: 'stdout', lineOrDiff: literal, detectorError: stamp}) + '\n';
  writeFileSync(file, event(1) + event(2) + event(3));
  const job = { mode: 'pipe', monitor: {} } as JobSummary, reader = { logPath: () => file };
  const page = await readJobLog(reader, job, 'events', {search: '^#2 .*UTC\\+05:45', context: 1}, kathmandu);
  const saved = JSON.stringify({...page, id: 'job_01234567'});
  assert.equal(page.matches, 1);
  assert.ok(page.text.includes(`2@${Buffer.byteLength(event(1))}> #2 ${stamp}`));
  writeFileSync(file, event(1).repeat(50));
  const smart = await readJobLog(reader, job, 'events', {limitBytes: 4096}, kathmandu);
  assert.ok(smart.truncated?.keys.length);
  assert.ok(logPageText(smart, utc).includes(`> #1 ${utc(at, true)}`));
  assert.ok(logPageText(smart, utc).includes(`#1 ${stamp} t stdout: ${at}`));
  rmSync(file);
  const show = (renderer: ToolRenderers, cwd: string) => {
    const card = new ToolExecutionComponent('job_read', 'read', {stream: 'events'}, {}, renderer, terminal(), cwd);
    const details = JSON.parse(saved);
    card.updateResult({content: [{type: 'text', text: page.text}], details, isError: false});
    card.setExpanded(true);
    const shown = stripVTControlCharacters(card.render(220).join('\n'));
    assert.equal(JSON.stringify(details), saved);
    assert.ok(shown.includes(`#1 ${stamp} t stdout: ${at} · detector failed: ${stamp}`));
    return shown;
  };
  const history = (child?: typeof utc) => {
    let resolve!: Parameters<ExtensionAPI['registerToolRenderer']>[0];
    const pi = { registerToolRenderer(fn: typeof resolve) { resolve = fn; }, on() {}, registerMessageRenderer() {}, registerEntryRenderer() {} } as unknown as ExtensionAPI;
    registerSuiteRenderers(pi, child && true, child);
    return resolve('job_read', () => undefined)!;
  };
  const early = history();
  const first = await host({root: east}); hosts.push(first);
  const second = await host({root: west}); hosts.push(second);
  const bound = (h: typeof first) => h.session.extensionRunner.resolveToolRenderers('job_read', () => h.session.getToolDefinition('job_read'))!;
  assert.ok(show(bound(first), west).includes(`> #2 ${stamp}`));
  assert.ok(show(early, east).includes(`> #2 ${stamp}`));
  assert.ok(show(bound(second), east).includes(`> #2 ${utc(at, true)}`));
  assert.ok(show(early, west).includes(`> #2 ${utc(at, true)}`));
  assert.ok(show(history(kathmandu), west).includes(`> #2 ${stamp}`));
  assert.ok(show(bound(first), west).includes(`> #2 ${stamp}`));
  assert.equal(process.env.TZ, originalTZ);
});
