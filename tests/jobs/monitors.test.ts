import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { agentDir, manager, owner, settled, testShell } from "../support/jobs.ts";
import { host } from "../support/host.ts";
import type { JobManager } from "../../src/jobs/manager.ts";
import type { JobSummary } from "../../src/jobs/types.ts";
import { compileMonitor, POLL_BOUNDARY } from '../../src/jobs/monitors/compile.ts';
import { JobMonitor, type MonitorEvent } from '../../src/jobs/monitors/runtime.ts';

const shell = testShell();
const cwd = () => mkdtempSync(join(tmpdir(), "pi-suite-mon-"));
const events = (jobs: JobManager, job: JobSummary) => readFileSync(jobs.logPath(job, "events"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

test("stream monitor: literal and threshold triggers, exact-line dedupe, cooldown and detector", { timeout: 30000 }, async () => {
  const jobs = manager();
  try {
    const { id } = await jobs.start({ cwd: cwd(), ...owner, command: "echo ERROR a; echo ERROR a; echo coverage 91%; echo coverage 72%; echo WARN 1; echo WARN 2", monitor: {
      triggers: [{ id: "error", literal: "ERROR" }, { id: "low", regex: "coverage (\\d+)%", threshold: { captureGroup: 1, op: "lt", value: 80 } },
        { id: "warn", regex: "/^WARN/", cooldownMs: 60000 }],
    } }, shell);
    const job = await settled(jobs, id);
    assert.deepEqual(events(jobs, job).map(event => `${event.triggerId}:${event.lineOrDiff}`), ["error:ERROR a", "low:coverage 72%", "warn:WARN 1"]);
    assert.equal(job.monitor?.events, 3);

    // The detector sees the candidate JSON and can drop or relabel it.
    const filtered = await jobs.start({ cwd: cwd(), ...owner, command: "echo hit keep; echo hit drop", monitor: {
      triggers: [{ id: "hit", literal: "hit" }],
      detector: { command: "read json; case \"$json\" in *drop*) echo false;; *) echo '{\"triggerId\":\"kept\"}';; esac" },
    } }, shell);
    const done = await settled(jobs, filtered.id);
    assert.deepEqual(events(jobs, done).map(event => `${event.triggerId}:${event.lineOrDiff}`), ["kept:hit keep"]);
  } finally { await jobs.shutdown(Date.now() + 5000); }
});

test('Pi env shell transport preserves multiline commands and stdin in pipe jobs, PTYs and detectors', {timeout: 20000}, async t => {
  const root = agentDir(), work = cwd(), jobs = manager(root);
  t.after(async () => {
    await jobs.shutdown(Date.now() + 5000);
    for (const dir of [root, work]) rmSync(dir, {recursive: true, force: true});
  });
  // Use Pi's own runner when Git Bash selects env, otherwise exercise the same contract with local Bash.
  const envShell = shell.commandTransport === 'env' ? shell : {...shell, commandTransport: 'env' as const,
    args: ['-c', 'test "$#" -eq 0 && eval -- "unset PI_BASH_COMMAND; ${PI_BASH_COMMAND:?}"']};
  const inherited = process.env.PI_BASH_COMMAND;
  for (const mode of ['pipe', 'pty'] as const) {
    const {id} = await jobs.start({cwd: work, ...owner, mode,
      command: `# ${'x'.repeat(8192)}\nread -r line\nprintf 'received:%s\\n' "$line"`, monitor: {
        triggers: [{id: 'raw', literal: 'received:'}],
        detector: {command: 'read -r json; case "$json" in *received:hello*) echo \'{"triggerId":"accepted"}\';; *) echo false;; esac'},
      }}, envShell);
    jobs.write(id, 'hello\n', {source: 'model', kind: 'text', text: 'hello'});
    const done = await settled(jobs, id);
    assert.equal(done.exitCode, 0);
    assert.deepEqual(events(jobs, done).map(event => `${event.triggerId}:${event.lineOrDiff}`), ['accepted:received:hello']);
  }
  assert.equal(process.env.PI_BASH_COMMAND, inherited);
});

test("poll-diff fires on changed output; file-watch fires on file events without a command", { timeout: 30000 }, async () => {
  const jobs = manager(), dir = cwd();
  try {
    writeFileSync(join(dir, "state"), "status: idle\n");
    // Each command is slower than intervalMs: wall-clock windows would alternate empty/full
    // samples even though state is unchanged. Iteration framing must emit exactly one change.
    const poll = await jobs.start({ cwd: dir, ...owner, command: "sleep 0.4; cat state", monitor: {
      strategy: "poll-diff", poll: { intervalMs: 300 }, triggers: [{ id: "changed", regex: "." }], dedupeExactLine: false,
    } }, shell);
    assert.equal(jobs.peek(poll.id).name, 'sleep 0.4; cat state', 'the display name comes from the requested command, not the poll transport loop');
    const watch = await jobs.start({ cwd: dir, ...owner, monitor: { strategy: "file-watch", fileWatch: { path: dir }, triggers: [{ id: "touched", literal: "flag" }] } }, shell);
    assert.equal(jobs.peek(watch.id).name, `watch ${dir}`);
    const baselineDeadline = Date.now() + 10000;
    while (readFileSync(jobs.logPath(poll, "stdout"), "utf8").split('status: idle').length < 4) {
      assert.ok(Date.now() < baselineDeadline, 'Poll command did not complete three stable iterations');
      await sleep(100);
    }
    assert.equal(jobs.peek(poll.id).monitor?.events, 0);
    writeFileSync(join(dir, "state"), "status: ready\n");
    writeFileSync(join(dir, "flag"), "x");
    const deadline = Date.now() + 10000;
    while ((!jobs.peek(poll.id).monitor?.events || !jobs.peek(watch.id).monitor?.events) && Date.now() < deadline) await sleep(100);
    await jobs.stop(poll.id); await jobs.stop(watch.id);
    const pollEvents = events(jobs, await settled(jobs, poll.id));
    assert.equal(pollEvents.length, 1);
    const [pollEvent] = pollEvents;
    assert.match(pollEvent.lineOrDiff, /idle" -> "status: ready/);
    const [watchEvent] = events(jobs, await settled(jobs, watch.id));
    assert.match(watchEvent.lineOrDiff, /^(RENAME|CHANGE) flag$/);
  } finally { await jobs.shutdown(Date.now() + 5000); }
});

test('bounded monitor reads preserve split UTF-8, OSC frames and final tails', async t => {
  const dir = cwd(); t.after(() => rmSync(dir, {recursive: true, force: true}));
  const readSize = 128 * 1024;
  async function drain(strategy: 'stream' | 'poll-diff', text: string, literal: string) {
    const path = join(dir, strategy); writeFileSync(path, text);
    const found: string[] = [];
    const config = compileMonitor({strategy, triggers: [{id: 'match', literal}]}, 'fixture', shell);
    const monitor = new JobMonitor(config, JobMonitor.sources([{path, stream: 'stdout'}], false), shell, dir,
      (event: Omit<MonitorEvent, 'eventId' | 'at'>) => found.push(event.lineOrDiff));
    await monitor.stop();
    return found;
  }
  // Split a UTF-8 character at the first I/O boundary, then finish a line without LF.
  const [first, last] = await drain('stream', 'x'.repeat(readSize - 1) + '雪first\r\n雪last', '雪');
  assert.equal(first?.slice(-6), '雪first'); assert.equal(last, '雪last');
  // Split the first OSC boundary; the completed second iteration is the only change.
  const fill = 'x'.repeat(readSize - 3 - 'BASE\n'.length);
  const changes = await drain('poll-diff', `BASE\n${fill}${POLL_BOUNDARY}READY${POLL_BOUNDARY}READY partial`, 'READY');
  assert.deepEqual(changes, ['Output changed at line 1: "BASE" -> "READY"']);
});

const lastToolText = (context: TranscriptContext) => {
  const result = context.messages.findLast(message => message.role === "toolResult");
  assert.ok(result?.role === "toolResult");
  return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
};

test("a monitor event ends a wait on its own job; the read events are not delivered again", { timeout: 30000 }, async () => {
  const h = await host({ root: agentDir(), tools: ["job_start", "job_read", "job_stop", "wait"] });
  let id = "";
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 0.5; echo 'server listening on 8080'; sleep 30", monitor: { triggers: [{ id: "up", literal: "listening" }] } })),
      context => { id = /job_[a-f0-9]{8}/.exec(lastToolText(context))![0]; return fauxAssistantMessage(fauxToolCall("wait", { ids: [id], timeoutMs: 20000 })); },
      context => {
        const text = lastToolText(context);
        assert.match(text, /^wait 0\/1 settled · returned early: a monitor event fired/);
        assert.match(text, /#1 up: server listening on 8080/);
        return fauxAssistantMessage(fauxToolCall("job_read", { id, stream: "events" }));
      },
      context => {
        assert.match(lastToolText(context), /#1 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC[+-]\d\d:\d\d up stdout: server listening on 8080/);
        return fauxAssistantMessage(fauxToolCall("job_stop", { id }));
      },
      () => fauxAssistantMessage("done"),
    ]);
    await h.session.prompt("Start the server and wait until it is up"); await h.idle();
    await sleep(300); await h.idle();
    assert.equal(h.faux.state.callCount, 5, "the event returned by wait does not wake the model again");
  } finally { await h.dispose(); }
});
