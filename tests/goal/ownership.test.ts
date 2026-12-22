import { contentText } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext, MessageEndEvent } from '@earendil-works/pi-coding-agent';
import { SessionBinding } from '../../src/runtime/binding.ts';
import { Notifications } from '../../src/runtime/notifications.ts';
import { GoalManager } from '../../src/goal/manager.ts';
import { Dock } from '../../src/ui/dock.ts';
import { StatusPublisher } from '../../src/ui/status.ts';
import { WaitRegistry } from '../../src/runtime/wait.ts';

function fixture() {
  const binding = new SessionBinding(), sessionId = randomUUID(), statuses = new Map<string, string | undefined>();
  const sent: string[] = [], entries: unknown[] = [];
  const pi = { appendEntry: (...args: unknown[]) => entries.push(args), sendMessage: (message: { content: string }) => sent.push(contentText(message.content)) } as unknown as ExtensionAPI;
  const notifications = new Notifications(pi, binding), status = new StatusPublisher(new Dock());
  let controller: AbortController;
  const ctx = { isIdle: () => false, hasPendingMessages: () => false, abort: () => controller?.abort(), get signal() { return controller?.signal; },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => [] },
    ui: { setStatus: (key: string, text?: string) => statuses.set(key, text), notify() {} },
  } as unknown as ExtensionContext;
  binding.bind(ctx); status.bind(ctx.ui, { goal: 'status', agents: 'status', jobs: 'status' });
  const g = new GoalManager(pi, binding, notifications, status, new WaitRegistry());
  const run = async (user = true) => { controller = new AbortController(); await g.beforeStart(user ? 'user' : 'custom'); await g.startRun(ctx); };
  return { g, binding, notifications, ctx, run, statuses, sent, entries, sessionId };
}
const event = { type: 'agent_before_settle', outcome: 'completed', continue: false, entries: [], context: { pendingMessages: [] } } as unknown as AgentBeforeSettleEvent;
const usage = { message: { role: 'assistant', usage: { totalTokens: 2 } } } as MessageEndEvent;

test('late usage preserves pause/edit; replacement, abort and binding changes reject stale tool ownership', async () => {
  const { g, ctx, run, binding, entries } = fixture();
  try {
    await g.start('Original', ctx, 100); await run(); const id = g.goal!.id;
    await g.pause(ctx); await g.messageEnd(usage, ctx);
    assert.equal(g.goal!.usedTokens, 2); assert.equal(g.goal!.status, 'paused');
    await assert.rejects(g.complete(id, 'Old audit', ctx), { code: 'STALE_BINDING' });
    await g.settled(true); await run();
    await g.edit('Changed revision', undefined, ctx); await g.messageEnd(usage, ctx);
    assert.equal(g.goal!.usedTokens, 2, 'an unrelated chat is not billed to the paused goal');
    await assert.rejects(g.complete(id, 'Old revision', ctx), { code: 'STALE_BINDING' });
    await g.start('Replacement', ctx); await g.messageEnd(usage, ctx);
    assert.equal(g.goal!.usedTokens, 0); await run();
    const current = g.goal!.id, cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(g.complete(current, 'Cancelled', ctx, cancelled.signal));
    binding.bind(ctx); await assert.rejects(g.complete(current, 'Revoked', ctx), { code: 'STALE_BINDING' });
    assert.deepEqual(entries, [], 'no state snapshots or usage entries are appended');
  } finally { g.detach(); }
});

test('temporary chats have no Goal tools; explicit resume preserves idempotent completion', async () => {
  const { g, ctx, run, notifications, sessionId } = fixture();
  try {
    await g.start('Audit full objective', ctx); await run(); await g.pause(ctx); await g.settled(true);
    assert.equal(await g.beforeStart('custom'), false); await g.settled(false); await run();
    const id = g.goal!.id;
    await assert.rejects(g.wait(id, 'Not execution', undefined, ctx), { code: 'NOT_RUNNING' });
    await assert.rejects(g.block(id, 'Not execution', 'Evidence', ctx), { code: 'NOT_RUNNING' });
    await g.messageEnd(usage, ctx); assert.equal(g.goal!.status, 'paused');
    await assert.rejects(g.complete(id, 'Unrelated work', ctx), { code: 'STALE_BINDING' });
    assert.equal(g.goal!.turns, 0);
    assert.equal(await g.resume(), 'waiting_host');
    await assert.rejects(g.complete(id, 'Late tool', ctx), { code: 'STALE_BINDING' });
    await assert.rejects(g.wait(id, 'Late wait', undefined, ctx), { code: 'STALE_BINDING' });
    await assert.rejects(g.block(id, 'Late block', 'Evidence', ctx), { code: 'STALE_BINDING' });
    await g.messageEnd(usage, ctx); assert.equal(g.goal!.turns, 0);
    await g.settled(false); await run(false);
    assert.equal(await g.complete(id, 'Verified existing work', ctx), true);
    const at = g.goal!.completedAt;
    assert.equal(await g.complete(id, 'Do not replace evidence', ctx), false);
    assert.equal(g.goal!.completedAt, at); assert.equal(g.goal!.progress, 'Verified existing work');
    assert.equal(notifications.has(sessionId, `goal:${id}`), false);
    await g.settled(false); await assert.rejects(g.complete(id, 'Expired', ctx), { code: 'STALE_BINDING' });
  } finally { g.detach(); }
});

test('a held deadline wake survives a side request retry and a new ordinary message', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const { g, ctx, run, notifications, sessionId } = fixture();
  try {
    await g.start('Waiting', ctx); await run();
    await g.wait(g.goal!.id, 'Deadline', 100, ctx); await g.settled(false);
    await run(); t.mock.timers.tick(150);
    g.endRun('Side failure', 'side'); await g.settled(false);
    assert.equal(await g.beforeStart('custom', 'side'), false);
    await g.settled(false); await run();
    assert.equal(g.contextView(ctx), undefined); assert.equal(notifications.beforeStart(true), undefined);
    assert.ok(notifications.has(sessionId, `goal:${g.goal!.id}`));
    await g.settled(false); assert.equal(await g.beforeStart('notification'), true);
    assert.equal(g.goal!.waiting, undefined);
  } finally { g.detach(); }
});

test('a stale notification run leaves the entire resume batch for a fresh run', async () => {
  const { g, ctx, run, notifications: n, sessionId, sent } = fixture();
  try {
    await g.start('Original', ctx); await g.pause(ctx); await run(false);
    const id = g.goal!.id;
    await g.messageEnd(usage, ctx); assert.equal(g.goal!.turns, 0);
    await assert.rejects(g.complete(id, 'Unauthorized', ctx), { code: 'STALE_BINDING' });
    await g.edit('Revised', undefined, ctx); assert.equal(ctx.signal?.aborted, false);
    assert.equal(await g.resume(), 'waiting_host');
    await g.beforeSettle(event); assert.equal(n.beforeSettle(event), undefined);
    let delivered = 0;
    n.enqueue(sessionId, 'agent:1', 'Agent done', () => delivered++);
    assert.equal(n.beforeSettle(event), undefined); assert.equal(delivered, 0);
    assert.ok(n.has(sessionId, `goal:${id}`));
    await g.settled(false);
    Object.assign(ctx, { isIdle: () => true }); n.flush(); n.flush();
    assert.deepEqual(sent, ['Agent done']); assert.equal(delivered, 1);
    await run(false); assert.equal(g.contextView(ctx)?.access, 'execute');
  } finally { g.detach(); }
});

test('resume supersedes an earlier abort of a notification but not a new Esc', async () => {
  const { g, ctx, run, notifications, sessionId } = fixture();
  try {
    await g.start('Resume safely', ctx); await g.pause(ctx); await run(false);
    ctx.abort(); assert.equal(await g.resume(), 'waiting_host');
    assert.equal(g.continuingAfterAbort, true);
    await g.settled(true); await run(false);
    assert.equal(g.contextView(ctx)?.access, 'execute');
    ctx.abort(); assert.equal(g.continuingAfterAbort, false);
    await g.settled(true); assert.equal(g.goal?.reason?.kind, 'cancelled');
    assert.equal(notifications.has(sessionId, `goal:${g.goal!.id}`), false);
  } finally { g.detach(); }
});

test('mixed notification delivery preserves event identity, omits redundant Goal text and counts callbacks once', async () => {
  const { g, ctx, run, notifications: n, sessionId } = fixture();
  try {
    await g.start('Work', ctx); await run(); let delivered = 0;
    n.enqueue(sessionId, 'job:1', 'Job finished', () => delivered++);
    n.enqueue(sessionId, 'agent:1', 'Agent finished', () => delivered++);
    await g.beforeSettle(event);
    assert.equal(n.beforeSettle({ ...event, continue: true }), undefined);
    assert.equal(n.beforeSettle({ ...event, context: { pendingMessages: [{}] } } as AgentBeforeSettleEvent), undefined);
    const result = n.beforeSettle(event)!;
    assert.equal(result.continue, true); assert.equal(result.entries!.length, 1);
    assert.match(JSON.stringify(result.entries), /Job finished.*Agent finished/);
    assert.ok(!JSON.stringify(result.entries).includes('Continue the current goal'));
    assert.equal(n.beforeSettle(event), undefined); assert.equal(delivered, 2);
    await g.beforeSettle(event);
    assert.match(JSON.stringify(n.beforeSettle(event)!.entries), /Continue the current goal/);
  } finally { g.detach(); }
});

test('clock reads do not persist ticks; pause freezes time and resume during older abort queues one wake', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] }); let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { g, ctx, run, statuses, entries, notifications, sessionId } = fixture(); Object.assign(ctx, { mode: 'tui' });
  try {
    await g.start('Clock', ctx); await run(); now = 65000; t.mock.timers.tick(1000);
    assert.equal(statuses.get('goal'), '🎯 goal 01:05'); assert.deepEqual(entries, []);
    assert.equal(await g.resume(), 'running'); assert.equal(notifications.has(sessionId, `goal:${g.goal!.id}`), false);
    await g.pause(ctx); now = 100000; t.mock.timers.tick(10000); assert.equal(g.elapsedMs, 65000);
    await g.resume(); await g.settled(true);
    assert.equal(g.goal!.status, 'active'); assert.ok(notifications.has(sessionId, `goal:${g.goal!.id}`));
    await run(); await g.wait(g.goal!.id, 'External work', undefined, ctx);
    now = 120000; t.mock.timers.tick(10000); assert.equal(g.elapsedMs, 65000);
  } finally { g.detach(); }
});

test('compaction preserves clock segments and cannot apply an old result to a new control', async t => {
  let now = 0; t.mock.method(performance, 'now', () => now);
  const { g, ctx, run, notifications, sessionId } = fixture();
  try {
    await g.start('Work', ctx);
    const control = g.control, request = `goal:${g.goal!.id}`;
    await g.compactFailed('threshold', false, 'Timeout', g.beforeCompact()()!);
    assert.ok(notifications.has(sessionId, request)); assert.equal(g.control, control);
    await run(); now = 100;
    const failed = g.beforeCompact(); now = 900;
    await g.compactFailed('threshold', false, 'Timeout', failed()!);
    now = 1000; const success = g.beforeCompact(); now = 5000;
    await g.compacted(false, success()!); now = 5100;
    assert.equal(g.elapsedMs, 300); assert.equal(g.control, control);
    assert.equal(notifications.has(sessionId, request), false);
    g.endRun('Final error', 'failed');
    await g.compactFailed('threshold', false, 'Timeout', g.beforeCompact()()!);
    await g.beforeSettle({...event, outcome: 'error'}); await g.settled(false);
    assert.equal(g.goal!.error, 'Final error');
    await g.resume(); assert.equal(g.goal!.lastCompactionIssue?.summary, 'Timeout');
    await run(); const late = g.beforeCompact(); await g.pause(ctx); await g.resume();
    assert.equal(late(), undefined); await g.settled(true); await run();
    await g.compactFailed('overflow', false, 'Server error', g.schedule);
    assert.equal(g.goal!.reason?.kind, 'compaction_failed'); assert.equal(g.goal!.lastCompactionIssue?.action, 'paused');
  } finally { g.detach(); }
});

test('quit/cold startup preserve diagnostics and current Goal across stale history branches', async () => {
  const { g, ctx, run, entries, notifications, sessionId } = fixture();
  try {
    await g.start('Persistent current Goal', ctx); await run(); await g.wait(g.goal!.id, 'Deadline', undefined, ctx);
    const id = g.goal!.id; await g.shutdown('quit');
    assert.equal(g.goal!.status, 'paused'); assert.equal(g.goal!.reason?.kind, 'shutdown');
    assert.equal(g.goal!.reason?.wait?.waiting, 'jobs');
    await g.restore(ctx, 'startup'); await g.restore(ctx, 'tree');
    assert.equal(g.goal!.id, id); assert.equal(g.goal!.reason?.kind, 'startup');
    await run();
    assert.equal(g.goal!.status, 'paused'); assert.equal(g.contextView(ctx), undefined);
    await g.beforeSettle(event); await g.settled(false);
    assert.equal(notifications.has(sessionId, `goal:${id}`), false);
    await g.resume(); await g.restore(ctx, 'tree'); assert.equal(g.goal!.status, 'active');
    await g.clear(ctx); await g.restore(ctx, 'tree'); assert.equal(g.goal, undefined);
    assert.deepEqual(entries, []);
  } finally { g.detach(); }
});

test('errors remain provisional until final settlement; retries do not count as inactivity rounds', async () => {
  const { g, ctx, notifications, sessionId } = fixture();
  try {
    await g.start('Recover', ctx); g.activity.delivered(); await g.beforeStart('notification'); await g.startRun(ctx);
    for (let i = 0; i < 6; i++) {
      g.endRun('429 retry'); await g.beforeSettle({ ...event, outcome: 'error', continue: true });
      assert.equal(g.goal!.status, 'active'); assert.equal(g.schedule, 'waiting_host'); await g.startRun(ctx);
    }
    g.endRun(); await g.beforeSettle(event); await g.settled(false);
    assert.ok(notifications.has(sessionId, `goal:${g.goal!.id}`));
    await g.beforeStart('notification'); await g.startRun(ctx); g.endRun('401 final failure');
    await g.beforeSettle({ ...event, outcome: 'error' }); assert.equal(g.goal!.status, 'active');
    await g.settled(false); assert.equal(g.goal!.reason?.kind, 'request_failed'); assert.equal(g.goal!.error, '401 final failure');
  } finally { g.detach(); }
});
