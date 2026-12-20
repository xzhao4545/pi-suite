import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { fauxAssistantMessage as message, fauxToolCall as tool } from '@earendil-works/pi-ai';
import { host, complete, goalView, goalId } from '../support/host.ts';

const error = (errorMessage = 'Request failed') => message('', { stopReason: 'error', errorMessage });
async function persistent(options: Parameters<typeof host>[0] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'suite-persistent-'));
  writeFileSync(join(root, 'pi-suite.json'), JSON.stringify({goal: {disableAutoStop: true}, runtime: {fallbackRetry: false}}));
  const h = await host({...options, root});
  return {...h, async dispose() { await h.dispose(); rmSync(root, { recursive: true, force: true }); }};
}

test('persistent Goal retries beyond native limits without double sleeps; disabled Pi retries still back off', {timeout: 15000}, async () => {
  const delays: string[] = [];
  const h = await persistent({retry: true, ui: ui => ({...ui, setStatus(key, text) {
    if (key === 'pi-suite:retry' && text) delays.push(text);
  }})});
  try {
    const native = () => error('503 service unavailable');
    h.faux.setResponses([native(), native(), native(), native(), error(), complete]);
    await h.session.prompt('/goal Recover'); await h.idle();
    assert.equal(h.goal()?.status, 'completed'); assert.equal(h.goal()?.turns, 6);
    assert.deepEqual(delays, [2, 4, 5].map(n => `Goal retry ${n} in 0.25s`));
    h.services.settingsManager.applyOverrides({retry: {enabled: false, baseDelayMs: 1}});
    h.faux.setResponses([error(), native(), ctx => message(tool('goal_wait', {goalId: goalId(ctx), reason: 'External work'}))]);
    await h.session.prompt('/goal Wait after recovering'); await h.idle();
    assert.equal(h.goal()?.waiting, 'jobs'); assert.equal(h.goal()?.turns, 3);
    assert.equal(delays.length, 5);
    const before = h.goal();
    h.faux.setResponses([ctx => { assert.equal(goalView(ctx).access, 'none'); return error(); }]);
    await h.session.prompt('Incidental chat'); await h.idle();
    assert.equal(delays.length, 5); assert.deepEqual(h.goal(), before);
  } finally { await h.dispose(); }
});

test('persistent backoff is interruptible by pause and Esc and does not bypass a token budget', {timeout: 15000}, async () => {
  let waiting = Promise.withResolvers<void>();
  const h = await persistent({ui: ui => ({...ui, setStatus(key, text) {
    if (key === 'pi-suite:retry' && text) waiting.resolve();
  }})});
  try {
    h.services.settingsManager.applyOverrides({retry: {enabled: false, baseDelayMs: 60000}});
    h.faux.setResponses([error(), error(), message('More work')]);
    await h.session.prompt('/goal Stop during backoff'); await waiting.promise;
    await h.session.prompt('/goal pause'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'manual');
    waiting = Promise.withResolvers<void>();
    await h.session.prompt('/goal resume'); await waiting.promise;
    await h.session.abort(); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'cancelled');
    await h.session.prompt('/goal --tokens 1 Respect budget'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'budget'); assert.equal(h.faux.state.callCount, 3);
  } finally { await h.dispose(); }
});

test('only opt-in Goals continue past idle and repeated rounds, and explicit blockers still stop them', {timeout: 15000}, async () => {
  const options: Parameters<typeof host>[0] = {tools: ['check'], extend: pi => pi.registerTool({
    name: 'check', label: 'Check', description: 'Check', parameters: Type.Object({}),
    execute: async () => ({content: [{type: 'text', text: 'Same evidence'}], details: {}, terminate: true}),
  })};
  const idle = () => message('Still working'), repeat = () => message(tool('check', {}));
  const h = await host(options);
  try {
    h.faux.setResponses([...Array.from({length: 5}, idle), ...Array.from({length: 5}, repeat)]);
    await h.session.prompt('/goal Check activity'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'no_tools');
    await h.session.prompt('/goal resume'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'repeated_tools');
  } finally { await h.dispose(); }
  const p = await persistent(options);
  try {
    p.faux.setResponses([...Array.from({length: 6}, idle), ...Array.from({length: 6}, repeat),
      ctx => message(tool('goal_blocked', {goalId: goalId(ctx), reason: 'Offline', evidence: 'Unavailable', repeatedTurns: 3}))]);
    await p.session.prompt('/goal Continue until blocked'); await p.idle();
    assert.equal(p.goal()?.reason?.kind, 'blocked'); assert.equal(p.goal()?.turns, 13);
  } finally { await p.dispose(); }
});
