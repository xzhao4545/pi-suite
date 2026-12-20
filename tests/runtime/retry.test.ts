import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentText, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import type { ExtensionContext, ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { Notifications } from '../../src/runtime/notifications.ts';
import { complete, goalView, host } from '../support/host.ts';
import { agentDir } from '../support/jobs.ts';

const failure = (errorMessage = 'unclassified failure') => fauxAssistantMessage('partial', {stopReason: 'error', errorMessage});
const ok = () => fauxAssistantMessage('ok');

test('/retry preserves tool results across reload and removes only internal triggers from replay', {timeout: 15000}, async () => {
  const h = await host({persisted: true, tools: ['task_list']});
  const requests: TranscriptContext[] = [];
  const capture = (ctx: TranscriptContext) => { requests.push(ctx); return ok(); };
  try {
    await h.session.sendCustomMessage({customType: '__retry_trigger', display: false, content: 'Retrying.'});
    h.faux.setResponses([fauxAssistantMessage(fauxToolCall('task_list', {})), failure(), failure(), capture, capture]);
    await h.session.prompt('Retrying.');
    const branch = h.session.sessionManager.getLeafId()!;
    await h.session.reload();
    for (let i = 0; i < 3; ++i) { await h.session.prompt('/retry'); await h.idle(); }
    assert.equal(h.faux.state.callCount, 4);
    assert.match(h.notices.at(-1)!.text, /No failed/);
    await h.session.prompt('next');
    for (const {messages} of requests) {
      assert.equal(messages.filter(m => m.role === 'user' && contentText(m.content) === 'Retrying.').length, 1);
      assert.equal(messages.filter(m => m.role === 'toolResult').length, 1);
      assert.ok(!messages.some(m => m.role === 'assistant' && m.stopReason === 'error' || m.role === 'user' && !contentText(m.content)));
    }
    assert.equal(requests.length, 2);
    assert.ok(!h.session.messages.some(m => m.role === 'custom' && m.customType.includes('retry')));
    await h.session.navigateTree(branch);
    h.faux.setResponses([capture]);
    await h.session.prompt('/retry'); await h.idle();
    assert.equal(requests.length, 3);
  } finally { await h.dispose(); }
});

test('busy commands do not queue another request; Esc allows a manual retry', {timeout: 10000}, async () => {
  const h = await host();
  const start = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([async () => { start.resolve(); await release.promise; return ok(); }, ok()]);
    const run = h.session.prompt('work'); await start.promise;
    await h.session.prompt('/retry');
    assert.match(h.notices.at(-1)!.text, /already in progress/);
    const stop = h.session.abort(); release.resolve(); await stop; await run;
    assert.equal(h.faux.state.callCount, 1);
    await h.session.prompt('/retry'); await h.idle();
    assert.equal(h.faux.state.callCount, 2);
  } finally { release.resolve(); await h.dispose(); }
});

test('empty Enter retries a failed Goal with execute access and continues automatically', {timeout: 10000}, async () => {
  const root = agentDir();
  writeFileSync(join(root, 'pi-suite.json'), JSON.stringify({runtime: {fallbackRetry: false, retryOnEmptyEnter: true}}));
  let input!: Parameters<ExtensionUIContext['onTerminalInput']>[0], text = '';
  const h = await host({root, retry: true, ui: ui => ({...ui, getEditorText: () => text, onTerminalInput(fn) { input = fn; return () => {}; }})});
  try {
    h.faux.setResponses([failure(), ctx => { assert.equal(goalView(ctx).access, 'execute'); return ok(); }, complete]);
    await h.session.prompt('/goal test'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'request_failed');
    text = 'draft'; assert.equal(input('\r'), undefined);
    text = ''; assert.deepEqual(input('\r'), {consume: true}); await h.idle();
    assert.equal(h.goal()?.status, 'completed'); assert.equal(h.faux.state.callCount, 3);
    assert.equal(h.goal()?.error, undefined);
    assert.equal(input('\r'), undefined);
  } finally { await h.dispose(); rmSync(root, {recursive: true, force: true}); }
});

test('/retry cannot resume an edited goal, an explicit pause or a failed side conversation', async () => {
  const h = await host();
  try {
    for (const command of ['/goal edit Changed', '/goal pause', 'Temporary question']) {
      h.faux.setResponses([failure()]);
      await h.session.prompt('/goal Original'); await h.idle();
      h.faux.setResponses([failure('side conversation')]);
      await h.session.prompt(command); await h.idle();
      const before = h.goal();
      let access: string | undefined;
      h.faux.setResponses([ctx => { access = goalView(ctx).access; return ok(); }]);
      await h.session.prompt('/retry'); await h.idle();
      assert.equal(access, 'none'); assert.deepEqual(h.goal(), before);
    }
  } finally { await h.dispose(); }
});

test('queued input interrupts Suite backoff and receives a new retry budget only on delivery', {timeout: 10000}, async () => {
  let start = Promise.withResolvers<void>();
  const h = await host({retry: true, ui: ui => ({...ui, setStatus(key, value) {
    if (key === 'pi-suite:retry' && value) start.resolve();
  }})});
  try {
    for (const kind of ['steer', 'followUp'] as const) {
      const before = h.faux.state.callCount;
      start = Promise.withResolvers<void>();
      h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 1, baseDelayMs: 60000}});
      h.faux.setResponses([failure(), failure('new request'), ok()]);
      const running = h.session.prompt('first'); await start.promise;
      h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 1, baseDelayMs: 1}});
      await h.session[kind](kind); await running; await h.idle();
      assert.equal(h.faux.state.callCount - before, 3);
      assert.equal(h.session.messages.findLast(m => m.role === 'assistant')?.stopReason, 'stop');
    }
  } finally { await h.dispose(); }
});

test('native attempts debit fallback allowance, including after another native error', {timeout: 10000}, async () => {
  const waits: string[] = [];
  const h = await host({retry: true, ui: ui => ({...ui, setStatus(key, value) {
    if (key === 'pi-suite:retry' && value) waits.push(value);
  }})});
  try {
    h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 2, baseDelayMs: 1}});
    const native = () => failure('503 service unavailable');
    h.faux.setResponses([native(), failure(), native(), failure()]);
    await h.session.prompt('mixed'); await h.idle();
    assert.equal(h.faux.state.callCount, 4);
    assert.deepEqual(waits, ['Retry 2/2 in 0.002s']);
  } finally { await h.dispose(); }
});

test('expedite uses the scheduled attempt and merges notices; exhaustion defers only the accumulated batch', {timeout: 10000}, async t => {
  const bind = Notifications.prototype.bind;
  let notices!: Notifications;
  t.mock.method(Notifications.prototype, 'bind', function (this: Notifications, ctx: ExtensionContext) {
    notices = this; bind.call(this, ctx);
  });
  const start = Promise.withResolvers<void>();
  const h = await host({retry: true, ui: ui => ({...ui, setStatus(key, value) {
    if (key === 'pi-suite:retry' && value) start.resolve();
  }})});
  const id = h.session.sessionManager.getSessionId(), seen: string[] = [];
  try {
    h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 1, baseDelayMs: 60000}});
    h.faux.setResponses([failure(), ctx => {
      seen.push(JSON.stringify(ctx.messages)); notices.enqueue(id, 'job:b', 'second notice'); return failure();
    }, ctx => { seen.push(JSON.stringify(ctx.messages)); return ok(); }]);
    const running = h.session.prompt('first'); await start.promise;
    notices.enqueue(id, 'job:a', 'first notice'); assert.equal(h.faux.state.callCount, 1);
    await h.session.prompt('/retry'); await running; await h.idle();
    assert.equal(h.faux.state.callCount, 2); assert.match(seen[0], /first notice/);
    assert.ok(notices.has(id, 'job:b')); notices.flush(); assert.ok(notices.has(id, 'job:b'));
    notices.enqueue(id, 'job:c', 'third notice'); await h.idle();
    assert.equal(h.faux.state.callCount, 3); assert.match(seen[1], /second notice.*third notice/);
  } finally { await h.dispose(); }
});
