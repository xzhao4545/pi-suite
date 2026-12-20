import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import type { Goal } from '../../src/goal/state.ts';
import { GoalWaitResources } from '../../src/goal/wait.ts';
import { acquireRuntime } from '../../src/jobs/runtime.ts';
import { SessionBinding } from '../../src/runtime/binding.ts';
import { ToolError } from '../../src/runtime/errors.ts';
import { WaitRegistry } from '../../src/runtime/wait.ts';
import { host, complete, goalId, goalView } from '../support/host.ts';
import { agentDir, testShell } from '../support/jobs.ts';

const lastText = (context: TranscriptContext) => {
  const result = context.messages.findLast(message => message.role === 'toolResult');
  assert.ok(result?.role === 'toolResult');
  return result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
};

test('a terminating tool leaves a pending job for the settlement continuation', { timeout: 15000 }, async () => {
  const h = await host();
  try {
    const cwd = h.services.cwd, runtime = acquireRuntime(cwd);
    assert.equal(runtime.mode, 'active');
    const jobs = runtime.manager, ownerSessionId = h.session.sessionManager.getSessionId();
    let received = '';
    h.faux.setResponses([async context => {
      const job = await jobs.start({ command: 'echo final-check', cwd, ownerSessionId, anchorEntryId: null }, testShell());
      await jobs.wait(job.id);
      return complete(context);
    }, context => { received = JSON.stringify(context.messages); return fauxAssistantMessage('checked'); }]);
    await h.session.prompt('/goal Check the result'); await h.idle();
    assert.equal(h.goal()?.status, 'completed');
    assert.equal(h.faux.state.callCount, 2);
    assert.match(received, /Background job result: .*final-check/);
  } finally { await h.dispose(); }
});

test('goal_wait resumes for the first listed settlement and batches unrelated results', { timeout: 15000 }, async () => {
  const root = agentDir(), h = await host({ root });
  try {
    const runtime = acquireRuntime(root);
    assert.equal(runtime.mode, 'active');
    const jobs = runtime.manager, ownerSessionId = h.session.sessionManager.getSessionId();
    const start = () => jobs.start({ command: 'read line; echo done', cwd: root, ownerSessionId, anchorEntryId: null }, testShell());
    const unrelated = (await start()).id, slow = (await start()).id, fast = (await start()).id;
    const finish = async (id: string) => { jobs.endInput(id); await jobs.wait(id); };
    const woke = Promise.withResolvers<TranscriptContext>();
    const waitFor = [slow, fast];
    const wait = (context: TranscriptContext) => fauxAssistantMessage(fauxToolCall('goal_wait', { goalId: goalId(context), reason: 'First build result', waitFor }));
    let response = '';
    h.faux.setResponses([wait, async context => {
      assert.equal(goalView(context).access, 'none');
      assert.deepEqual(h.goal()?.waitFor, waitFor);
      await finish(fast);
      return fauxAssistantMessage('Side question answered');
    }, context => { woke.resolve(context); return wait(context); }, context => {
      response = lastText(context); return complete(context);
    }]);
    await h.session.prompt('/goal Read the first build result'); await h.idle();
    assert.deepEqual(h.goal()?.waitFor, waitFor);
    await finish(unrelated); await h.idle();
    assert.equal(h.faux.state.callCount, 1, 'an unlisted settlement stays queued');
    await h.session.prompt('Unrelated question');
    assert.equal(goalView(await woke.promise).access, 'execute');
    const wake = JSON.stringify((await woke.promise).messages.filter(message => message.role === 'user'));
    await h.idle();
    assert.equal(jobs.peek(slow).state, 'running', 'the second job is not required to settle');
    assert.match(wake, new RegExp(`${fast} completed`)); assert.match(wake, new RegExp(`${unrelated} completed`));
    assert.match(response, new RegExp(`^Not waiting: already settled \\(${fast}\\)`));
    assert.equal(h.faux.state.callCount, 4); assert.equal(h.goal()?.turns, 3); assert.equal(h.goal()?.status, 'completed');
  } finally { await h.dispose(); }
});

test('a deadline during a failed or aborted side chat wakes one fresh authorized request', { timeout: 15000 }, async () => {
  for (const outcome of ['error', 'abort']) {
    const h = await host();
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const access: string[] = [];
    try {
      h.faux.setResponses([
        ctx => fauxAssistantMessage(fauxToolCall('goal_wait', {goalId: goalId(ctx), reason: 'Deadline', resumeAfterMs: 250})),
        async ctx => {
          access.push(goalView(ctx).access); started.resolve(); await release.promise;
          return fauxAssistantMessage('', {stopReason: 'error', errorMessage: 'Temporary failure'});
        },
        ctx => { access.push(goalView(ctx).access); return complete(ctx); },
      ]);
      await h.session.prompt('/goal Verify work'); await h.idle();
      const side = h.session.prompt('Side question'); await started.promise;
      await sleep(h.goal()!.resumeAt! - Date.now() + 30);
      assert.equal(h.goal()?.waiting, 'jobs', 'the deadline does not grant execution');
      const abort = outcome === 'abort' ? h.session.abort() : undefined;
      release.resolve(); await abort; await side; await h.idle();
      assert.deepEqual(access, ['none', 'execute'], outcome);
      assert.equal(h.goal()?.status, 'completed'); assert.equal(h.goal()?.turns, 2);
    } finally { release.resolve(); await h.dispose(); }
  }
});

test('restored waits ignore missing history IDs while a queryable object is pending', () => {
  const binding = new SessionBinding(), waits = new WaitRegistry();
  binding.bind({ sessionManager: { getSessionId: () => 'wait-fixture' } } as ExtensionContext);
  const historical = 'job_deadbeef', live = 'job_abcdef01';
  let settled = false, wakes = 0, listener: (() => void) | undefined;
  waits.register({ prefix: 'job_', settlement(id) {
    if (id === historical) throw new ToolError('HISTORY_READ_ONLY', 'Job is not controlled by this Pi process', id);
    return { id, settled, state: settled ? 'completed' : 'running', summary: '' };
  }, subscribe(callback) { listener = callback; return () => { listener = undefined; }; }, unread: () => [], consume() {} });
  const resources = new GoalWaitResources(binding, waits), wake = () => { wakes++; };
  const goal: Goal = { id: 'goal', revision: 0, text: 'Wait for results', status: 'active', automatic: true,
    usedTokens: 0, elapsedMs: 0, turns: 0, progress: '', waiting: 'jobs', waitFor: [historical, live] };
  resources.arm(goal, wake);
  assert.equal(wakes, 0, 'an unavailable historical job is not a new settlement');
  settled = true; listener!();
  assert.equal(wakes, 1);
  resources.arm({ ...goal, waitFor: [historical] }, wake);
  assert.equal(wakes, 2, 'a list with no observable objects cannot wait indefinitely');
});
