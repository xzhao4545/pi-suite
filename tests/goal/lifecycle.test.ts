import { test } from "node:test";
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { host, complete, goalId, goalView } from "../support/host.ts";

test("real host rejects invalid goal evidence, continues unfinished work once, then terminates on verified completion", { timeout: 15000 }, async () => {
  const h = await host();
  const errors: string[] = [];
  try {
    h.faux.setResponses([
      context => fauxAssistantMessage(fauxToolCall("goal_complete", { goalId: goalId(context), summary: " " })),
      context => {
        errors.push(JSON.stringify(context.messages.findLast(message => message.role === "toolResult")));
        return fauxAssistantMessage(fauxToolCall("goal_blocked", { goalId: goalId(context), reason: "blocker", evidence: " ", repeatedTurns: 3 }));
      },
      context => {
        errors.push(JSON.stringify(context.messages.findLast(message => message.role === "toolResult")));
        return fauxAssistantMessage(fauxToolCall("goal_wait", { goalId: goalId(context), reason: " " }));
      },
      context => {
        errors.push(JSON.stringify(context.messages.findLast(message => message.role === "toolResult")));
        return fauxAssistantMessage("Implemented; checking");
      }, complete,
    ]);
    await h.session.prompt("/goal Implement and verify"); await h.idle();
    assert.equal(errors.length, 3); for (const error of errors) assert.match(error, /INVALID_ARGS:/);
    assert.equal(h.faux.state.callCount, 5);
    assert.equal(h.goal()?.status, "completed"); assert.equal(h.goal()?.turns, 5);
    assert.match(h.statuses.get("goal") ?? "", /^✅ goal \d+:\d{2}(?::\d{2})?$/);
    assert.ok(h.writes.some(text => text?.startsWith("🎯 goal "))); assert.ok(h.writes.some(text => text?.startsWith("⏳ goal ")));
    assert.ok(h.session.sessionManager.getBranch().some(e => e.type === "custom_message" && e.customType === "pi-suite:notification"));
  } finally { await h.dispose(); }
});

test('ordinary chats leave paused and completed goals untouched, including usage and evidence', { timeout: 15000 }, async () => {
  const h = await host();
  try {
    for (const state of ['request_failed', 'manual', 'blocked', 'budget'] as const) {
      h.faux.setResponses([state === 'request_failed' ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Original provider failure' }) :
        state === 'budget' ? fauxAssistantMessage('Budget spent') :
        context => fauxAssistantMessage(fauxToolCall(state === 'blocked' ? 'goal_blocked' : 'goal_wait', state === 'blocked' ?
          { goalId: goalId(context), reason: 'External obstacle', evidence: 'Repeated obstacle', repeatedTurns: 3 } :
          { goalId: goalId(context), reason: 'Arranged deadline', resumeAfterMs: 10000 }))]);
      await h.session.prompt(`/goal ${state === 'budget' ? '--tokens 1 ' : ''}Audit every original requirement`); await h.idle();
      if (state === 'manual') await h.session.prompt('/goal pause');
      assert.equal(h.goal()?.status, 'paused'); assert.equal(h.goal()?.reason?.kind, state); assert.equal(h.goal()?.automatic, false);
      const before = h.goal()!, calls = h.faux.state.callCount;
      h.faux.setResponses([context => {
        assert.equal(goalView(context).access, 'none');
        return fauxAssistantMessage('Unrelated answer');
      }]);
      await h.session.prompt('What is 2 + 2?'); await h.idle();
      assert.equal(h.faux.state.callCount, calls + 1); assert.deepEqual(h.goal(), before);
      if (state === 'budget') await h.session.prompt('/goal edit --tokens 100k');
      h.faux.setResponses([complete]); await h.session.prompt('/goal resume'); await h.idle();
      assert.equal(h.goal()?.status, 'completed');
      const completed = h.goal();
      h.faux.setResponses([ctx => { assert.equal(goalView(ctx).access, 'none'); return fauxAssistantMessage('Done'); }]);
      await h.session.prompt('Confirm the existing completed goal.'); await h.idle();
      assert.deepEqual(h.goal(), completed);
      await h.session.prompt('/goal stop'); assert.equal(h.goal()?.status, 'completed');
      await h.session.prompt('/goal clear'); assert.equal(h.goal(), undefined);
    }
  } finally { await h.dispose(); }
});

test('ordinary requests back off to the configured cap and Esc cancels a pending fallback', {timeout: 10000}, async () => {
  const waits: string[] = [];
  const waiting = Promise.withResolvers<void>();
  const h = await host({retry: true, ui: ui => ({...ui, setStatus(key, text) {
    ui.setStatus(key, text);
    if (key === 'pi-suite:retry' && text) { waits.push(text); if (waits.length === 4) waiting.resolve(); }
  }})});
  const error = () => fauxAssistantMessage('', {stopReason: 'error', errorMessage: 'upstream_error: 服务暂时不可用，请联系管理员。'});
  try {
    h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 3, baseDelayMs: 10, maxAgentDelayMs: 30}});
    h.faux.setResponses([error(), error(), error(), fauxAssistantMessage('ok'), error()]);
    await h.session.prompt('first');
    assert.deepEqual(waits, ['Retry 1/3 in 0.01s', 'Retry 2/3 in 0.02s', 'Retry 3/3 in 0.03s']);
    h.services.settingsManager.applyOverrides({retry: {enabled: true, maxRetries: 1, baseDelayMs: 60000, maxAgentDelayMs: 60000}});
    const running = h.session.prompt('second');
    await waiting.promise; await h.session.abort(); await running;
    assert.equal(h.statuses.get('pi-suite:retry'), undefined);
    assert.equal(h.faux.state.callCount, 5);
  } finally { await h.dispose(); }
});

test("host retry succeeds without suite retry; exhausted retries persist final failure", { timeout: 15000 }, async () => {
  const h = await host({ retry: true });
  try {
    const error = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" });
    h.faux.setResponses([error(), complete]);
    await h.session.prompt("/goal Verify retry success"); await h.idle();
    assert.equal(h.faux.state.callCount, 2); assert.equal(h.goal()?.status, "completed");
    h.faux.setResponses([error(), error()]);
    await h.session.prompt("/goal Verify final error"); await h.idle();
    assert.equal(h.faux.state.callCount, 4); assert.equal(h.goal()?.status, 'paused'); assert.equal(h.goal()?.reason?.kind, 'request_failed');
    assert.match(h.goal()?.error ?? "", /503/); assert.match(h.statuses.get("goal") ?? "", /^⏸ goal \d+:\d{2}(?::\d{2})?$/);
    h.faux.setResponses([error(), error()]);
    await h.session.prompt('/retry'); await h.idle();
    assert.equal(h.faux.state.callCount, 6); assert.equal(h.goal()?.reason?.kind, 'request_failed');
    const paused = h.goal();
    h.faux.setResponses([error(), context => {
      assert.equal(goalView(context).access, 'none');
      return fauxAssistantMessage('Handled job result');
    }]);
    await h.session.sendCustomMessage({ customType: 'pi-suite:notification', display: true, content: 'Job result' }, { triggerTurn: true });
    await h.idle();
    assert.equal(h.faux.state.callCount, 8); assert.deepEqual(h.goal(), paused);
  } finally { await h.dispose(); }
});

test("Esc preserves the goal and explicit resume wakes it without a user message, including after reload", { timeout: 15000 }, async () => {
  const h = await host();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage("interrupted"); }]);
    await h.session.prompt("/goal Keep control after Esc"); await started.promise;
    const aborted = h.session.abort(); release.resolve(); await aborted; await h.idle();
    assert.equal(h.goal()?.status, 'paused'); assert.equal(h.goal()?.automatic, false);
    assert.match(h.statuses.get("goal") ?? "", /^⏸ goal \d+:\d{2}(?::\d{2})?$/);
    h.faux.setResponses([context => {
      assert.equal(goalView(context).access, 'none', 'foreign work receives no current Goal permission');
      assert.ok(context.messages.filter(m => m.role === "system").every(m => !("pi-suite-goal" in (m.sections ?? {}))), "foreign work removes the stale goal section");
      return fauxAssistantMessage("foreign work finished");
    }]);
    await h.session.sendCustomMessage({ customType: "other-extension", content: "Independent work", display: false }, { triggerTurn: true });
    assert.equal(h.goal()?.automatic, false); assert.equal(h.faux.state.callCount, 2);
    h.faux.setResponses([complete]); await h.session.prompt("/goal resume"); await h.idle();
    assert.equal(h.goal()?.status, "completed"); assert.equal(h.faux.state.callCount, 3);
    await h.session.reload();
    h.faux.setResponses([complete]); await h.session.prompt('/goal Start another goal after reload'); await h.idle();
    assert.equal(h.goal()?.status, 'completed'); assert.equal(h.faux.state.callCount, 4, 'reload must not restore the old stop');
  } finally { release.resolve(); await h.dispose(); }
});

test('a running Goal can be replaced without waiting for another user message', { timeout: 15000 }, async () => {
  const h = await host();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Old objective'); }, context => {
      assert.equal(goalView(context).objective, 'Replacement objective');
      return complete(context);
    }]);
    await h.session.prompt('/goal Original objective'); await started.promise;
    const original = h.goal()!.id;
    await h.session.prompt('/goal Replacement objective');
    release.resolve(); await h.idle();
    assert.notEqual(h.goal()?.id, original);
    assert.equal(h.goal()?.status, 'completed'); assert.equal(h.faux.state.callCount, 2);
  } finally { release.resolve(); await h.dispose(); }
});

test('resume during a paused custom retry starts one independent execution after the retry', { timeout: 15000 }, async () => {
  let starts = 0;
  const h = await host({ extend: pi => { pi.on('before_agent_start', () => { starts++; }); } });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const views: ReturnType<typeof goalView>[] = [];
  try {
    h.faux.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Request failed' }),
      async context => {
        views.push(goalView(context)); started.resolve(); await release.promise;
        return fauxAssistantMessage(fauxToolCall('goal_complete', {goalId: goalId(context), summary: 'Late completion'}));
      },
      context => { views.push(goalView(context)); return fauxAssistantMessage('Handled the rejected tool'); },
      context => { views.push(goalView(context)); return fauxAssistantMessage('More work remains'); },
      context => fauxAssistantMessage(fauxToolCall('goal_wait', { goalId: goalId(context), reason: 'External work' })),
    ]);
    await h.session.prompt('/goal Resume on the next request'); await h.idle();
    const retry = h.session.sendCustomMessage({ customType: '__retry_trigger', content: 'Retrying.', display: false }, { triggerTurn: true });
    await started.promise;
    await h.session.prompt('/goal resume'); await h.session.prompt('/goal resume');
    release.resolve(); await retry; await h.idle();
    const late = h.session.messages.find(m => m.role === 'toolResult' && m.toolName === 'goal_complete');
    assert.ok(late?.role === 'toolResult' && late.isError);
    assert.deepEqual(views.map(v => [v.status, v.access, v.control]), [['paused', 'none', 2], ['paused', 'none', 2], ['active', 'execute', 3]]);
    assert.equal(starts, 3, 'only one new host run for both resume commands');
    assert.equal(h.goal()?.waiting, 'jobs'); assert.equal(h.faux.state.callCount, 5);
    assert.equal(h.goal()?.turns, 3, 'the outstanding retry is never metered');
  } finally { release.resolve(); await h.dispose(); }
});

test('resuming a temporary chat grants execute only to a fresh Goal run across compaction', { timeout: 15000 }, async () => {
  const h = await host({ compact: true, keepRecentTokens: 0, contextWindow: 12000, reserveTokens: 2000, extend: pi => {
    pi.on('session_before_compact', event => ({ compaction: { summary: 'Compacted safely',
      firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));
  } });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let starts = 0, compacted = false;
  const off = h.session.subscribe(event => {
    if (event.type === 'agent_start') starts++;
    if (event.type === 'compaction_end' && event.reason === 'threshold' && event.result) compacted = true;
  });
  try {
    const wait = (context: Parameters<typeof goalId>[0]) => fauxAssistantMessage(fauxToolCall('goal_wait', {
      goalId: goalId(context), reason: 'External work',
    }));
    h.faux.setResponses([wait, async context => {
      assert.equal(goalView(context).access, 'none');
      started.resolve(); await release.promise;
      return fauxAssistantMessage('progress '.repeat(4200));
    }, context => {
      assert.equal(goalView(context).access, 'execute');
      assert.ok(compacted, 'the threshold compaction runs before the resumed request');
      assert.equal(starts, 3, 'the resumed request has a new low-level run');
      return wait(context);
    }]);
    await h.session.prompt('/goal Audit and continue'); await h.idle();
    await h.session.prompt('/goal pause');
    const audit = h.session.prompt('Audit current progress'); await started.promise;
    await h.session.prompt('/goal resume');
    release.resolve(); await audit; await h.idle();
    const result = h.session.messages.findLast(message => message.role === 'toolResult' && message.toolName === 'goal_wait');
    assert.ok(result?.role === 'toolResult' && !result.isError);
    assert.equal(h.goal()?.waiting, 'jobs');
    assert.equal(h.faux.state.callCount, 3, 'goal_wait stops without an extra resume wake');
  } finally { release.resolve(); off(); await h.dispose(); }
});

test("Esc skips a native ask without consent and the same goal turn continues", { timeout: 15000 }, async () => {
  const h = await host({ answer: "cancel" });
  try {
    h.faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("ask_user", { question: "Approve action?", timeoutMs: 0 })),
      context => {
        const message = context.messages.findLast(message => message.role === "toolResult");
        assert.ok(message?.role === "toolResult");
        assert.equal((message.details as { status: string }).status, 'skipped');
        assert.match(message.content.map(part => part.type === "text" ? part.text : "").join(""), /skipped.*not consent[\s\S]*unanswered/);
        return complete(context);
      },
    ]);
    await h.session.prompt("/goal Verify skipped questions keep execution alive"); await h.idle();
    assert.equal(h.faux.state.callCount, 2); assert.equal(h.goal()?.status, "completed");
    assert.equal(h.goal()?.waiting, undefined);
  } finally { await h.dispose(); }
});

test("an explicit budget stops model work, can be raised, and clear removes the goal", { timeout: 15000 }, async () => {
  const h = await host();
  try {
    h.faux.setResponses([fauxAssistantMessage("Progress")]);
    await h.session.prompt("/goal --tokens 1 Stay within budget"); await h.idle();
    assert.equal(h.goal()?.status, 'paused'); assert.equal(h.goal()?.reason?.kind, 'budget'); assert.equal(h.faux.state.callCount, 1);
    assert.ok(h.goal()!.usedTokens >= 1); assert.match(h.statuses.get("goal") ?? "", /^⏸ goal \d+:\d{2}(?::\d{2})?$/);
    h.faux.setResponses([complete]);
    await h.session.prompt("/goal edit --tokens 100k"); await h.session.prompt("/goal resume"); await h.idle();
    assert.equal(h.goal()?.status, "completed");
    await h.session.prompt("/goal clear"); assert.equal(h.goal(), undefined); assert.equal(h.statuses.get("goal"), undefined);
  } finally { await h.dispose(); }
});

test("real host manual compact and overflow recovery keep one continuation and goal ownership", { timeout: 15000 }, async () => {
  const reasons: string[] = [];
  const h = await host({ compact: true, keepRecentTokens: 0, extend: pi => {
    pi.on("session_before_compact", event => {
      reasons.push(event.reason);
      return { compaction: { summary: "Conversation compacted", firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore } };
    });
  } });
  try {
    h.faux.setResponses([fauxAssistantMessage("Initial context recorded")]);
    await h.session.prompt("Initial conversation context. ".repeat(100));
    h.faux.setResponses([context => fauxAssistantMessage(fauxToolCall("goal_wait", { goalId: goalId(context), reason: "Arranged external work" }))]);
    await h.session.prompt("/goal Preserve the goal through compaction"); await h.idle();
    const id = h.goal()!.id;
    await h.session.compact(); await h.idle();
    assert.equal(h.goal()?.waiting, "jobs"); assert.equal(h.goal()?.id, id); assert.equal(h.faux.state.callCount, 2);
    h.faux.setResponses([() => {
      // Pi ignores errors timestamped before the compaction boundary. Build this
      // response for the new request, with a distinct millisecond from that boundary.
      const boundary = h.session.sessionManager.getBranch().findLast(e => e.type === "compaction")!;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded",
        timestamp: Math.max(Date.now(), Date.parse(boundary.timestamp) + 1) });
    }, complete]);
    await h.session.prompt("/goal resume"); await h.idle();
    assert.ok(reasons.includes("manual")); assert.ok(reasons.includes("overflow"));
    assert.equal(h.faux.state.callCount, 4); assert.equal(h.goal()?.status, "completed"); assert.equal(h.goal()?.id, id);
  } finally { await h.dispose(); }
});

test("reload/tree share the current Goal and never roll back to selected branch state", { timeout: 15000 }, async () => {
  const h = await host();
  try {
    const emptyBranch = h.session.sessionManager.appendCustomEntry("test:anchor", {});
    h.faux.setResponses([context => fauxAssistantMessage(fauxToolCall("goal_wait", { goalId: goalId(context), reason: "Arranged deadline" }))]);
    await h.session.prompt("/goal Restore selected branch"); await h.idle();
    const id = h.goal()!.id, leaf = h.session.sessionManager.getLeafId()!;
    await h.session.reload(); assert.equal(h.goal()?.id, id); assert.equal(h.goal()?.waiting, "jobs");
    const count = h.session.sessionManager.getEntryCount();
    await h.session.navigateTree(emptyBranch);
    assert.equal(h.goal()?.id, id); assert.equal(h.goal()?.waiting, 'jobs');
    assert.equal(h.session.sessionManager.getEntryCount(), count, "navigation must not append outgoing goal into the selected branch");
    await h.session.navigateTree(leaf);
    assert.equal(h.goal()?.id, id); assert.match(h.statuses.get("goal") ?? "", /^⏳ goal \d+:\d{2}(?::\d{2})?$/);
    assert.equal(h.faux.state.callCount, 1);
    const activeEntry = h.session.sessionManager.getBranch().find(e => e.type === 'custom_message' && e.customType === 'pi-suite:goal-context')!;
    const resumed = Promise.withResolvers<void>();
    h.faux.setResponses([context => { resumed.resolve(); return complete(context); }]);
    await h.session.navigateTree(activeEntry.id);
    assert.equal(h.goal()?.waiting, 'jobs', 'navigation cannot restore earlier execution');
    await h.session.prompt('/goal resume'); await resumed.promise; await h.idle();
    assert.equal(h.goal()?.id, id); assert.equal(h.goal()?.status, "completed"); assert.equal(h.faux.state.callCount, 2);
    await h.session.navigateTree(leaf);
    assert.equal(h.goal()?.status, 'completed', 'current completion is shared across every history leaf');
  } finally { await h.dispose(); }
});

test("manual compact aborts an active response without restarting the paused goal", { timeout: 15000 }, async () => {
  const h = await host({ compact: true, keepRecentTokens: 0, extend: pi => {
    pi.on("session_before_compact", event => ({ compaction: { summary: "Compacted safely",
      firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));
  } });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([fauxAssistantMessage("Initial context")]);
    await h.session.prompt("Conversation before goal. ".repeat(100));
    h.faux.setResponses([
      async () => { started.resolve(); await release.promise; return fauxAssistantMessage("Cancelled while compacting"); },
      complete,
    ]);
    await h.session.prompt("/goal Compact during work"); await started.promise;
    const compacting = h.session.compact(); release.resolve(); await compacting; await h.idle();
    assert.equal(h.faux.state.callCount, 2); assert.equal(h.goal()?.reason?.kind, 'cancelled');
    await h.session.prompt('/goal edit Continue after compaction');
    assert.equal(h.goal()?.status, 'paused');
    await h.session.prompt('/goal resume'); await h.idle();
    assert.equal(h.faux.state.callCount, 3); assert.equal(h.goal()?.status, "completed");
    assert.ok(h.writes.some(text => text?.startsWith("⏳ goal ")));
  } finally { release.resolve(); await h.dispose(); }
});

test("threshold compact preserves active work; cancelled compact leaves the target awaiting recovery", { timeout: 15000 }, async () => {
  let cancel = false; const reasons: string[] = [];
  const h = await host({ compact: true, keepRecentTokens: 0, contextWindow: 12000, reserveTokens: 2000, extend: pi => {
    pi.on("session_before_compact", event => {
      reasons.push(event.reason);
      return cancel ? { cancel: true } : { compaction: { summary: "Compacted context",
        firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
    });
  } });
  try {
    h.faux.setResponses([fauxAssistantMessage("Seed response")]);
    await h.session.prompt("Seed user context. ".repeat(100));
    h.faux.setResponses([fauxAssistantMessage("progress ".repeat(4200)), complete]);
    await h.session.prompt("/goal Verify threshold recovery"); await h.idle();
    assert.ok(reasons.includes("threshold")); assert.equal(h.goal()?.status, "completed");
    h.faux.setResponses([context => fauxAssistantMessage(fauxToolCall("goal_wait", {
      goalId: goalId(context), reason: "External work",
    }))]);
    await h.session.prompt("/goal Verify cancelled compaction"); await h.idle();
    cancel = true; await assert.rejects(h.session.compact(), /Compaction cancelled/);
    assert.equal(h.goal()?.status, 'paused'); assert.equal(h.goal()?.automatic, false);
    assert.equal(h.goal()?.reason?.wait?.waiting, 'jobs'); assert.equal(h.faux.state.callCount, 4);
  } finally { await h.dispose(); }
});

test("reload restores one deadline wakeup and does not leave a runnable stale timer", { timeout: 15000 }, async () => {
  const h = await host(); const resumed = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([
      context => fauxAssistantMessage(fauxToolCall("goal_wait", { goalId: goalId(context), reason: "Arranged deadline", resumeAfterMs: 200 })),
      context => { resumed.resolve(); return complete(context); },
    ]);
    await h.session.prompt("/goal Wake after reload"); await h.idle();
    const id = h.goal()!.id;
    await h.session.reload(); await resumed.promise; await h.idle();
    assert.equal(h.goal()?.id, id); assert.equal(h.goal()?.status, "completed"); assert.equal(h.faux.state.callCount, 2);
  } finally { await h.dispose(); }
});
