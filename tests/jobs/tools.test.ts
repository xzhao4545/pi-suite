import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { stripVTControlCharacters } from 'node:util';
import { terminal } from '../support/terminal.ts';
import { Transcript } from '../../src/ui/transcript.ts';
import type { Dock } from '../../src/ui/dock.ts';
import { host } from "../support/host.ts";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { agentDir, testShell } from "../support/jobs.ts";
import { acquireRuntime } from '../../src/jobs/runtime.ts';

const TOOLS = ["job_start", "job_list", "job_read", "job_write", "job_stop", "wait"];
function lastToolText(context: TranscriptContext): string {
  const result = context.messages.findLast(message => message.role === "toolResult");
  assert.ok(result && result.role === "toolResult", "expected a tool result");
  return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
}
const jobId = (context: TranscriptContext) => {
  const id = /job_[a-f0-9]{8}/.exec(lastToolText(context))?.[0];
  assert.ok(id, "tool result names the job"); return id;
};
const notices = (branch: SessionEntry[], id: string) => branch
  .filter(entry => entry.type === "custom_message" && entry.customType === "pi-suite:notification" && JSON.stringify(entry.content).includes(id));

test('tool turns deliver unread jobs before the next request; only result-bearing reads cancel them', { timeout: 15000 }, async () => {
  const tui = terminal(32, 100);
  let dock!: Dock, ui!: ExtensionContext['ui'];
  const h = await host({ tools: [...TOOLS, 'job_get'], ui: context => ui = { ...context,
    setWidget: (key, factory) => { if (key === 'pi-suite:dock' && typeof factory === 'function') dock = factory(tui, context.theme) as Dock; },
  } });
  try {
    const cwd = h.services.cwd, runtime = acquireRuntime(cwd);
    assert.equal(runtime.mode, 'active');
    const jobs = runtime.manager, ownerSessionId = h.session.sessionManager.getSessionId();
    const finish = async () => {
      const job = await jobs.start({ command: 'echo first; echo second', cwd, ownerSessionId, anchorEntryId: null }, testShell());
      await jobs.wait(job.id); return job.id;
    };
    const ids: string[] = [], requests: TranscriptContext[] = [];
    h.faux.setResponses([
      async () => { ids.push(await finish()); return fauxAssistantMessage(fauxToolCall('job_list', { state: 'finished' })); },
      async ctx => { requests.push(ctx); ids.push(await finish()); return fauxAssistantMessage(fauxToolCall('job_get', { id: ids[1], detail: true })); },
      async ctx => { requests.push(ctx); ids.push(await finish()); return fauxAssistantMessage(fauxToolCall('job_read', { id: ids[2] })); },
      async ctx => { requests.push(ctx); ids.push(await finish()); return fauxAssistantMessage(fauxToolCall('job_read', { id: ids[3], search: 'first' })); },
      ctx => { requests.push(ctx); return fauxAssistantMessage('done'); },
    ]);
    await h.session.prompt('Continue working'); await h.idle();
    assert.equal(h.faux.state.callCount, 5, 'no extra settlement request');
    assert.match(JSON.stringify(requests[0].messages.at(-1)), new RegExp(`Background job result: ${ids[0]}`));
    assert.match(lastToolText(requests[1]), /output \(untrusted data; more with job_read\)/);
    assert.match(lastToolText(requests[2]), /first\r?\nsecond/);
    assert.match(JSON.stringify(requests[3].messages.at(-1)), new RegExp(`Background job result: ${ids[3]}`));
    const branch = h.session.sessionManager.getBranch();
    assert.deepEqual(ids.map(id => notices(branch, id).length), [1, 0, 0, 1]);
    const batches = branch.filter(entry => entry.type === 'custom_message' && entry.customType === 'pi-suite:notification');
    assert.equal(batches.length, 2);
    // Rebuild from persisted data with Pi's native custom message component, not the model transcript.
    const history = new Transcript(tui, cwd, undefined, { theme: ui.theme,
      getMessageRenderer: type => h.session.extensionRunner.getMessageRenderer(type), getEntryRenderer: () => undefined });
    history.setEntries(structuredClone(batches));
    const lines = () => history.render(100).map(stripVTControlCharacters).filter(line => line.trim());
    assert.deepEqual(lines().map(line => line.match(/job_[a-f0-9]{8}/)?.[0]), [ids[0], ids[3]]);
    history.toggleTools(); assert.match(lines().join('\n'), /first\s+second/);
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let steered = '';
    h.faux.setResponses([async () => { held.resolve(); await release.promise; return fauxAssistantMessage('first answer'); },
      ctx => { steered = JSON.stringify(ctx.messages); return fauxAssistantMessage('done'); }]);
    const run = h.session.prompt('Start first request'); await held.promise;
    try {
      const late = await finish();
      assert.match(stripVTControlCharacters(dock.render(100).join('\n')), /Results · 1 pending/);
      assert.equal(notices(h.session.sessionManager.getBranch(), late).length, 0, 'painting the Dock does not deliver the result');
      await h.session.prompt('Also check the result', { streamingBehavior: 'steer' });
      release.resolve(); await run; await h.idle();
      assert.match(steered, new RegExp(`Background job result: ${late}.*Also check the result`));
    } finally { release.resolve(); await run; }
    assert.doesNotMatch(dock.render(100).join('\n'), /pending/);
  } finally { await h.dispose(); }
});

test("wait returns the settlement and consumes it; job_read shows the output", { timeout: 30000 }, async () => {
  let ctx!: ExtensionContext;
  const h = await host({ root: agentDir(), tools: [...TOOLS, 'job_get'], extend: pi => { pi.on('session_start', (_event, context) => { ctx = context; }); } });
  let id = "";
  const log = ['from-job', ...Array.from({ length: 80 }, (_, i) => `WARN ${i} 构建完成 ${'x'.repeat(80)}`)];
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: `printf '%s\\n' ${log.map(line => `'${line}'`).join(' ')}`, name: "echo" })),
      context => { id = jobId(context); return fauxAssistantMessage(fauxToolCall("wait", { ids: [id], timeoutMs: 20000 })); },
      context => {
        assert.match(lastToolText(context), new RegExp(`wait 1/1 settled\\n${id} completed · exit 0`));
        return fauxAssistantMessage(fauxToolCall("job_read", { id }));
      },
      context => {
        const text = lastToolText(context);
        assert.match(text, new RegExp(`^${id} completed · exit 0 · [0-9.]+s · pipe · stdout bytes 0-`));
        assert.match(text, /from-job/);
        return fauxAssistantMessage("done");
      },
    ]);
    await h.session.prompt("Run it"); await h.idle();
    const got = await h.session.getToolDefinition('job_get')!.execute('get', { id }, new AbortController().signal, undefined, ctx as never);
    const gotText = got.content.map(part => part.type === 'text' ? part.text : '').join('\n');
    assert.match(gotText, /output \(untrusted data; more with job_read\):\nstdout:\n[\s\S]*from-job/);
    const readText = async (params: Record<string, unknown>) => (await h.session.getToolDefinition('job_read')!.execute('line', { id, ...params }, new AbortController().signal, undefined, ctx as never))
      .content.map(part => part.type === 'text' ? part.text : '').join('\n');
    const last = await readText({ line: -2 });
    assert.match(last, /· lines 80-81 of 81\n/); assert.ok(!last.includes('from-job') && last.includes('WARN 79'), 'line -2 reads the last two lines only');
    const first = await readText({ line: 1, lines: 1 });
    assert.match(first, /· lines 1-1 of 81\n/); assert.ok(first.includes('from-job') && !first.includes('WARN 0 '));
    const shifted = await readText({ line: 2, offset: 5, lines: 1 });
    assert.match(shifted, /· lines 2-2 of 81\n/); assert.ok(shifted.includes('\n0 构建完成') && !shifted.includes('WARN'), 'offset 5 skips "WARN " from the start of line 2');
    let request: Record<string, unknown> = { id, search: '/^WARN/', context: 0, limitBytes: 1024 }, matches = 0;
    for (;;) {
      const result = await h.session.getToolDefinition('job_read')!.execute('continuation', request, new AbortController().signal, undefined, ctx as never);
      const page = result.details as { nextOffset: number; matches: number };
      matches += page.matches;
      const text = result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
      const hint = /more: job_read\((\{.*\})\)/.exec(text);
      if (!hint) break;
      request = JSON.parse(hint[1]);
      assert.deepEqual(request, { id, stream: 'stdout', offset: page.nextOffset, search: '/^WARN/', context: 0, limitBytes: 1024 });
    }
    assert.equal(matches, 80, 'following actual search hints preserves the original query and limits');
    await sleep(300); await h.idle();
    assert.equal(h.faux.state.callCount, 4, "a result already returned by wait does not wake the model again");
    assert.equal(notices(h.session.sessionManager.getBranch(), id).length, 0);
  } finally { await h.dispose(); }
});

test("a job settling after the turn wakes the owner session exactly once; status counts it while active", { timeout: 30000 }, async () => {
  const h = await host({ root: agentDir(), tools: TOOLS });
  let id = "";
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 1; echo late" })),
      context => { id = jobId(context); return fauxAssistantMessage("started"); },
      context => {
        const notice = context.messages.findLast(message => message.role === "user");
        assert.match(JSON.stringify(notice), new RegExp(`${id} completed · exit 0`));
        assert.match(JSON.stringify(notice), /stdout:.*late/s, 'the completion wake includes its settled output preview');
        return fauxAssistantMessage("job finished");
      },
    ]);
    await h.session.prompt("Start it"); await h.idle();
    assert.equal(h.statuses.get("pi-suite:runtime"), "⚙1");
    const deadline = Date.now() + 15000;
    while (h.faux.state.callCount < 3 && Date.now() < deadline) await sleep(50);
    await h.idle(); await sleep(300); await h.idle();
    assert.equal(h.faux.state.callCount, 3);
    assert.equal(notices(h.session.sessionManager.getBranch(), id).length, 1);
    assert.equal(h.statuses.get("pi-suite:runtime"), undefined, "no active jobs clears the count");
  } finally { await h.dispose(); }
});

test("job_list filters, rejects mixed id and list arguments, and job_stop reports real cleanup", { timeout: 30000 }, async () => {
  const h = await host({ root: agentDir(), tools: TOOLS });
  try {
    let id = "";
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30", name: "sleeper" })),
      context => { id = jobId(context); return fauxAssistantMessage(fauxToolCall("job_list", {})); },
      context => {
        assert.match(lastToolText(context), new RegExp(`^1 active job \\(session\\)\\n${id} running`));
        return fauxAssistantMessage(fauxToolCall("job_list", { id, state: "all" }));
      },
      context => {
        assert.match(lastToolText(context), /INVALID_ARGS/);
        return fauxAssistantMessage(fauxToolCall("job_stop", { id }));
      },
      context => {
        assert.match(lastToolText(context), new RegExp(`^${id} stopped · .* · stop user\\nstopped; managed processes confirmed gone`));
        return fauxAssistantMessage(fauxToolCall("job_read", { id, stream: "output" }));
      },
      context => {
        assert.match(lastToolText(context), /UNSUPPORTED_STREAM/);
        return fauxAssistantMessage("checked");
      },
    ]);
    await h.session.prompt("Exercise list and stop"); await h.idle();
    assert.equal(h.faux.state.callCount, 6);
  } finally { await h.dispose(); }
});

test("wait on one job returns when another of this session settles; that result is not delivered again", { timeout: 30000 }, async () => {
  const h = await host({ root: agentDir(), tools: TOOLS });
  let fast = "", slow = "";
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 0.5; echo fast" })),
      context => { fast = jobId(context); return fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30" })); },
      context => { slow = jobId(context); return fauxAssistantMessage(fauxToolCall("wait", { ids: [slow], timeoutMs: 20000 })); },
      context => {
        const text = lastToolText(context);
        assert.match(text, /^wait 0\/1 settled · returned early: another job, agent run or workflow settled/);
        assert.match(text, new RegExp(`also:\\n${fast} completed · exit 0`)); assert.match(text, new RegExp(`pending: ${slow}`));
        return fauxAssistantMessage(fauxToolCall("job_stop", { id: slow }));
      },
      () => fauxAssistantMessage("done"),
    ]);
    await h.session.prompt("Run both"); await h.idle();
    await sleep(300); await h.idle();
    assert.equal(h.faux.state.callCount, 5);
    assert.equal(notices(h.session.sessionManager.getBranch(), fast).length, 0);
  } finally { await h.dispose(); }
});

test("a user steering message ends a running wait without stopping the job", { timeout: 30000 }, async () => {
  const h = await host({ root: agentDir(), tools: TOOLS });
  let id = "";
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30" })),
      context => { id = jobId(context); return fauxAssistantMessage(fauxToolCall("wait", { ids: [id], timeoutMs: 20000 })); },
      context => {
        assert.match(lastToolText(context), new RegExp(`^wait 0/1 settled · returned early: the user sent a message\\n${id} running`));
        assert.match(JSON.stringify(context.messages.at(-1)), /check the logs instead/);
        return fauxAssistantMessage(fauxToolCall("job_stop", { id }));
      },
      () => fauxAssistantMessage("stopped"),
    ]);
    const run = h.session.prompt("Start and wait");
    const deadline = Date.now() + 10000;
    while (h.faux.state.callCount < 2 && Date.now() < deadline) await sleep(20);
    await sleep(200);
    await h.session.prompt("check the logs instead", { streamingBehavior: "steer" });
    await run; await h.idle();
    assert.equal(h.faux.state.callCount, 4);
  } finally { await h.dispose(); }
});
