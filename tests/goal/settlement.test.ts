import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { fauxAssistantMessage as message, fauxToolCall as tool } from '@earendil-works/pi-ai';
import { host, complete, goalId, goalView } from '../support/host.ts';
import { goalDetails } from '../../src/goal/presentation.ts';

test('threshold summary failure keeps execution through the next compact and one continuation', {timeout: 15000}, async () => {
  for (const persistent of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'goal-compact-'));
    writeFileSync(join(root, 'pi-suite.json'), JSON.stringify({goal: {disableAutoStop: persistent}}));
    let attempts = 0;
    const h = await host({root, tools: ['check'], compact: true, keepRecentTokens: 0, contextWindow: 50000, reserveTokens: 40000,
      extend: pi => {
        pi.registerTool({name: 'check', label: 'Check', description: 'Check', parameters: Type.Object({}),
          execute: async () => ({content: [{type: 'text', text: 'x'.repeat(42000)}], details: {}})});
        pi.on('session_before_compact', (event, ctx) => {
          if (++attempts === 1) return; // Use the SDK's summary request and fail it at the provider.
          const control = ctx.sessionManager.getBranch().findLast(e => e.type === 'custom_message' && e.customType === 'pi-suite:goal-control');
          return {compaction: {summary: 'Work in progress', firstKeptEntryId: persistent ? control!.id : event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore}};
        });
      }});
    try {
      const check = () => message(tool('check', {}), {stopReason: 'toolUse'});
      const views: ReturnType<typeof goalView>[] = [], states: (string | undefined)[] = [];
      h.faux.setResponses([
        ctx => message(tool('goal_wait', {goalId: goalId(ctx), reason: 'Wait'})), message('Side answer'),
        ctx => { views.push(goalView(ctx)); return check(); },
        message('', {stopReason: 'error', errorMessage: 'Timeout: private provider details'}),
        () => { states.push(h.statuses.get('goal')); return check(); },
        ctx => {
          h.services.settingsManager.applyOverrides({compaction: {enabled: false}});
          states.push(h.statuses.get('goal')); views.push(goalView(ctx)); return message('Phase finished');
        }, complete,
      ]);
      await h.session.prompt('/goal Test objective'); await h.idle();
      await h.session.prompt('Side question'); await h.session.prompt('/goal resume'); await h.idle();
      assert.equal(h.goal()?.status, 'completed'); assert.equal(attempts, 2); assert.equal(h.faux.state.callCount, 7);
      assert.deepEqual(views[1], views[0]); assert.equal(views[1].objective, 'Test objective');
      assert.deepEqual(states.map(state => state?.startsWith('🎯')), [true, true]);
      const details = goalDetails(h.goal()!, 'idle', 0);
      assert.match(details, /threshold.*continued/i); assert.doesNotMatch(details, /private provider details/);
    } finally { await h.dispose(); rmSync(root, {recursive: true, force: true}); }
  }
});

test('final settlement distinguishes response failure, provider abort and an unconfirmed continuation', {timeout: 15000}, async () => {
  for (const mode of ['empty', 'aborted', 'invalid', 'withdrawn']) {
    const h = await host({extend: pi => {
      if (mode === 'invalid') pi.on('agent_before_settle', () => ({continue: true}));
      // Suite registers its own handler during startup. Simulate a later extension withdrawing the proposal.
      if (mode === 'withdrawn') pi.on('session_start', () => { pi.on('agent_before_settle', () => ({continue: false})); });
    }});
    try {
      h.faux.setResponses([mode === 'empty' ? message('', {stopReason: 'error', errorMessage: ''}) :
        mode === 'aborted' ? message('', {stopReason: 'aborted'}) : message('Still working')]);
      await h.session.prompt('/goal Test settlement'); await h.idle();
      assert.equal(h.goal()?.reason?.kind, mode === 'empty' ? 'request_failed' : mode === 'aborted' ? 'response_aborted' : 'continuation_interrupted', mode);
      assert.equal(h.faux.state.callCount, 1);
      if (mode === 'empty') {
        assert.ok(h.goal()?.error); h.faux.setResponses([complete]); await h.session.prompt('/retry'); await h.idle();
        assert.equal(h.goal()?.status, 'completed');
      }
    } finally { await h.dispose(); }
  }
});

test('abort after goal_wait commits pauses that wait, not the next explicit resume', {timeout: 15000}, async () => {
  const h = await host({extend: pi => pi.on('tool_execution_end', (event, ctx) => {
    if (event.toolName === 'goal_wait') ctx.abort();
  })});
  try {
    h.faux.setResponses([ctx => message(tool('goal_wait', {goalId: goalId(ctx), reason: 'Build', resumeAfterMs: 5000})), complete]);
    await h.session.prompt('/goal Verify build'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'cancelled'); assert.ok(h.goal()?.reason?.wait?.resumeAt);
    await h.session.prompt('/goal resume'); await h.idle();
    assert.equal(h.goal()?.status, 'completed'); assert.equal(h.faux.state.callCount, 2);
  } finally { await h.dispose(); }
});
