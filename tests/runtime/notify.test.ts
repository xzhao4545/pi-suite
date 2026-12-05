import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { AgentBeforeSettleEvent, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getKeybindings, TuiAltScreen } from '@earendil-works/pi-tui';
import { CompletionNotifier } from '../../src/notify/index.ts';
import { Notifications } from '../../src/runtime/notifications.ts';
import { createSuite } from '../../src/runtime/suite.ts';
import { defaults } from '../../src/runtime/config.ts';
import { host, complete, goalId } from '../support/host.ts';
import { terminal, terminalUI } from '../support/terminal.ts';

const OUT = '\x1b[O', IN = '\x1b[I', ON = '\x1b[?1004h', OFF = '\x1b[?1004l', BEL = '\x07';
class Input extends EventEmitter {
  readableFlowing = true;
  send(text: string | Buffer) { this.emit('data', text); }
  handoff(owned: boolean) { this.readableFlowing = owned; this.emit(owned ? 'resume' : 'pause'); }
}
function screenFixture() {
  const input = new Input(), writes: string[] = [], titles: string[] = [];
  const regular = terminal();
  regular.terminal.write = text => { writes.push(text); };
  regular.terminal.setTitle = title => { titles.push(title); };
  const fullscreen = new TuiAltScreen(regular.terminal);
  let screen = regular;
  const ui = terminalUI(() => screen);
  return { input, writes, titles, ui, mode: (mode: 'regular' | 'fullscreen') => { screen = mode === 'regular' ? regular : fullscreen; } };
}

function notifierFixture() {
  const fixture = screenFixture(), config = { ...defaults.notify };
  const ctx = { mode: 'tui', cwd: 'project', ui: fixture.ui } as ExtensionContext;
  const notifier = new CompletionNotifier(() => config, fixture.input);
  return { ...fixture, config, ctx, notifier };
}

test('focus is initially unknown, parsed across chunks, and cleared by focus-in or a key', () => {
  const { notifier, ctx, input, writes, titles } = notifierFixture();
  notifier.bind(ctx);
  try {
    notifier.show(); input.send('\x1b['); notifier.show();
    assert.deepEqual(writes, [ON]);
    input.send(Buffer.from('O'));
    input.send('\x1b[20'); input.send('0~text\x1b['); input.send('I\x1b[20'); input.send('1~');
    input.send('\x1b[?1;2c'); // Device attributes reply, not a key.
    notifier.show();
    assert.deepEqual(writes, [ON, BEL]);
    input.send('\x1b'); input.send('[I'); notifier.show();
    assert.deepEqual(writes, [ON, BEL]);
    input.send(OUT); notifier.show(); input.send('界'); notifier.show();
    assert.deepEqual(writes, [ON, BEL, BEL]);
    assert.deepEqual(titles, [], 'the terminal title is never touched');
  } finally { notifier.detach(); }
});

test('stdin handoffs drop stale focus and parser state, refresh mode, and release owned 1004', () => {
  const { notifier, ctx, input, writes, mode } = notifierFixture();
  notifier.bind(ctx);
  input.send(OUT); notifier.show(); input.send('\x1b[');
  input.handoff(false);
  assert.equal(input.listenerCount('data'), 0);
  mode('fullscreen'); input.handoff(true); input.send('O'); notifier.show();
  assert.deepEqual(writes, [ON, BEL, OFF]);
  input.send(OUT); notifier.show(); notifier.detach();
  assert.deepEqual(writes, [ON, BEL, OFF, BEL], 'fullscreen must not write 1004');
  assert.deepEqual(input.eventNames(), []);
  mode('regular'); notifier.bind(ctx); notifier.detach();
  assert.deepEqual(writes.slice(-2), [ON, OFF]);
});

test('notify.enabled switches the bell off without touching focus tracking', () => {
  const { notifier, ctx, input, config, titles, writes, mode } = notifierFixture();
  mode('fullscreen'); notifier.bind(ctx); input.send(OUT);
  try {
    config.enabled = false; notifier.show();
    assert.deepEqual(writes, []);
    config.enabled = true; notifier.show();
    assert.deepEqual(writes, [BEL]);
    assert.deepEqual(titles, []);
  } finally { notifier.detach(); }
});

async function suiteFixture(options: Parameters<typeof host>[0] = {}) {
  const fixture = screenFixture(); fixture.mode('fullscreen');
  const { setTitle, setWidget } = fixture.ui;
  const h = await host({ ...options, extension: pi => {
    let suite: ReturnType<typeof createSuite> | undefined;
    pi.on('session_start', async (event, ctx) => {
      const bind = await (suite ??= createSuite(pi, ctx, fixture.input));
      await bind(ctx, event.reason, event.previousSessionFile);
    });
  }, ui: ui => ({ ...ui, setTitle, setWidget, ...options.ui?.({ ...ui, setTitle, setWidget }) }) });
  return { ...h, ...fixture };
}

test('settled skips unknown focus, abort, non-TUI, and Goals waiting on jobs; completed or paused Goals ring', async () => {
  const h = await suiteFixture();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([fauxAssistantMessage('Unknown focus')]);
    await h.session.prompt('Unknown focus'); assert.deepEqual(h.writes, []);
    h.input.send(OUT);
    h.faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('Interrupted'); }]);
    const run = h.session.prompt('Abort this'); await entered.promise;
    const abort = h.session.abort(); release.resolve(); await abort; await run;
    assert.deepEqual(h.writes, []);
    h.faux.setResponses([ctx => fauxAssistantMessage(fauxToolCall('goal_wait', { goalId: goalId(ctx), reason: 'Waiting for jobs', resumeAfterMs: 60_000 }))]);
    await h.session.prompt('/goal Wait without the user'); await h.idle();
    assert.deepEqual(h.writes, [], 'the command alone does not wake an aborted session');
    await h.session.prompt('Proceed and wait for the jobs'); await h.idle();
    assert.equal(h.goal()?.waiting, 'jobs'); assert.deepEqual(h.writes, []);
    h.faux.setResponses([complete]);
    await h.session.prompt('/goal resume'); await h.idle();
    assert.equal(h.goal()?.status, 'completed'); assert.deepEqual(h.writes, [BEL]);
    h.faux.setResponses([ctx => fauxAssistantMessage(fauxToolCall('goal_blocked', { goalId: goalId(ctx), reason: 'Blocked', evidence: 'Unavailable', repeatedTurns: 3 }))]);
    await h.session.prompt('/goal Report a blocker'); await h.idle();
    assert.equal(h.goal()?.reason?.kind, 'blocked'); assert.deepEqual(h.writes, [BEL, BEL]);
    assert.deepEqual(h.titles, [], 'the terminal title is never touched');
  } finally { release.resolve(); await h.dispose(); }
  assert.deepEqual(h.input.eventNames(), []);

  const rpc = await suiteFixture({ mode: 'rpc' });
  try {
    rpc.input.send(OUT); rpc.faux.setResponses([fauxAssistantMessage('RPC done')]);
    await rpc.session.prompt('Do not notify'); assert.deepEqual(rpc.writes, []); assert.deepEqual(rpc.input.eventNames(), []);
  } finally { await rpc.dispose(); }
});

test('the real SDK does not settle or ring between retries; final request failure rings once', async () => {
  const h = await suiteFixture({ retry: true });
  const events: string[] = [];
  const unsubscribe = h.session.subscribe(event => {
    if (['agent_settled', 'auto_retry_start', 'auto_retry_end'].includes(event.type)) events.push(event.type);
  });
  const error = () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 service unavailable' });
  try {
    h.input.send(OUT);
    h.faux.setResponses([error(), () => {
      assert.deepEqual(events, ['auto_retry_start']); assert.deepEqual(h.writes, []); return error();
    }]);
    await h.session.prompt('/goal Exhaust retry'); await h.idle();
    assert.equal(h.faux.state.callCount, 2);
    assert.deepEqual(events, ['auto_retry_start', 'auto_retry_end', 'agent_settled']);
    assert.equal(h.goal()?.reason?.kind, 'request_failed'); assert.deepEqual(h.writes, [BEL]);
  } finally { unsubscribe(); await h.dispose(); }
});

test('an actual queue delivery during Goal settlement suppresses the intermediate reminder', async t => {
  const h = await suiteFixture();
  const beforeSettle = Notifications.prototype.beforeSettle;
  t.mock.method(Notifications.prototype, 'beforeSettle', function (this: Notifications, event: AgentBeforeSettleEvent) {
    if (event.outcome === 'error') {
      const sequence = this.deliverySequence;
      this.enqueue(h.session.sessionManager.getSessionId(), 'test:wake', 'Continue after this result');
      assert.equal(this.deliverySequence, sequence, 'enqueue while running is not a delivery');
    }
    return beforeSettle.call(this, event);
  });
  try {
    h.input.send(OUT);
    h.faux.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Request failed' }), ctx => {
      assert.match(JSON.stringify(ctx.messages), /Continue after this result/);
      assert.deepEqual(h.writes, [], 'settled must notice the delivery from Goal’s hold release, not only its own flush');
      return fauxAssistantMessage('Continuation finished');
    }]);
    await h.session.prompt('/goal Check delivery before explicit flush'); await h.idle();
    assert.equal(h.faux.state.callCount, 2); assert.deepEqual(h.writes, [BEL]);
  } finally { await h.dispose(); }
});

test('ask rings once on first render for every outcome, and not before it is displayed', { timeout: 10_000 }, async () => {
  for (const outcome of ['answered', 'skipped', 'timed_out', 'cancelled', 'before_render'] as const) {
    const controller = new AbortController();
    const h = await suiteFixture({ ui: ui => ({ ...ui,
      custom: async factory => new Promise((resolve, reject) => {
        Promise.resolve(factory(terminal(), ui.theme, getKeybindings() as never, resolve)).then(view => {
          assert.deepEqual(h.writes, [], 'creating the view is not displaying it');
          if (outcome === 'before_render') controller.abort();
          view.render(40); view.render(40);
          assert.deepEqual(h.writes, outcome === 'before_render' ? [] : [BEL]);
          if (outcome === 'answered') { view.handleInput?.('\r'); view.handleInput?.('\r'); }
          else if (outcome === 'skipped') view.handleInput?.('\x1b');
          else if (outcome === 'cancelled') controller.abort();
        }).catch(reject);
      }),
    }) });
    try {
      h.input.send(OUT);
      const result = await h.session.getToolDefinition('ask_user')!.execute('test-ask', {
        question: 'Continue?', defaultAnswer: 'yes', timeoutMs: outcome === 'timed_out' ? 1 : 0,
      }, controller.signal, undefined, h.session.extensionRunner.createContext() as never);
      assert.partialDeepStrictEqual(result.details, { status: outcome === 'before_render' ? 'cancelled' : outcome });
      assert.deepEqual(h.titles, [], 'the terminal title is never touched');
    } finally { await h.dispose(); }
  }
});
