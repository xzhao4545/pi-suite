import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fauxProvider, fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { SessionManager, type ExtensionCommandContext, type ExtensionContext, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, getKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import { host } from '../support/host.ts';
import { agentDir } from '../support/jobs.ts';
import { terminal } from '../support/terminal.ts';
import { agentRuntime } from '../../src/agents/runtime.ts';
import { AgentManager } from '../../src/agents/manager.ts';
import { parentModelRuntime } from '../../src/agents/models.ts';
import { executeAgent } from '../../src/agents/runner.ts';
import { loadConfig } from '../../src/runtime/config.ts';
import { agentTypeLocations, writeAgentType } from '../../src/runtime/config-edit.ts';
import { chooseModelSettings, editTypeModel, updateAgentModel } from '../../src/agents/model-editor.ts';
import { recordsIn } from '../../src/agents/records.ts';
import { DetailsView } from '../../src/ui/details.ts';
import { BrowserView } from '../../src/ui/browser.ts';
import { ViewerNavigation } from '../../src/ui/viewer/navigation.ts';
import { chooseBrowserAction } from '../support/browser.ts';

async function setup() {
  const root = agentDir(), other = fauxProvider({ provider: 'suite-model-test', models: [{ id: 'reasoning', name: 'Deep analysis', reasoning: true }, { id: 'plain', reasoning: false }] });
  let ctx!: ExtensionContext, authenticated = true;
  const h = await host({ root, persisted: true, tools: ['agent_start', 'agent_send', 'agent_get'], extend: pi => {
    pi.registerProvider({ ...other.provider, auth: { apiKey: { name: 'Offline auth', resolve: async ({ credential }) => authenticated ? { auth: { apiKey: credential?.key } } : undefined } } });
    pi.on('session_start', (_event, context) => { ctx = context; });
  } });
  await h.session.modelRuntime.refresh({ allowNetwork: false });
  return { ...h, root, other, ctx, manager: agentRuntime().owner, config: loadConfig(root, root),
    async loseAuth() { authenticated = false; await h.session.modelRuntime.refresh({ allowNetwork: false }); },
    async cleanup() { await h.dispose(); rmSync(root, { recursive: true, force: true }); } };
}

test('M1 guards admission and SDK startup while preserving parent dynamic Provider/auth/router through nested and resumed children', { timeout: 15000 }, async () => {
  const h = await setup(), runtime = h.session.modelRuntime, routes: (number | undefined)[] = [], sdkSessions = new Set<string>();
  try {
    assert.strictEqual(parentModelRuntime(h.ctx), runtime);
    const registry = Object.create(h.ctx.modelRegistry);
    for (const broken of [undefined, {}]) {
      Object.defineProperty(registry, 'runtime', { value: broken, configurable: true });
      await assert.rejects(h.manager.start({ prompt: 'must not allocate' }, { ctx: { ...h.ctx, modelRegistry: registry } }, h.config),
        /Pi compatibility error: ModelRegistry.runtime.*no independent runtime/);
      assert.equal(h.manager.runs.size, 0); assert.equal(h.other.state.callCount, 0);
    }
    await runtime.setRuntimeApiKey(h.other.provider.id, 'parent-only-runtime-key');
    runtime.registerVirtualModel({ provider: 'suite-model-router', id: 'auto', name: 'Runtime-only route',
      thinkingLevels: ['off', 'high'], route(request) {
        const state = request.state as number | undefined;
        routes.push(state);
        return { model: h.other.getModel('reasoning')!, thinkingLevel: request.thinkingLevel, state: (state ?? 0) + 1 };
      } });
    mkdirSync(join(h.root, 'agents'), { recursive: true });
    writeFileSync(join(h.root, 'agents', 'bridge.md'), '---\nname: bridge\nallowed_subagents: all\nmodel: suite-model-router/auto\nthinking: high\nextensions: false\nskills: false\n---\nUse the inherited runtime.');
    const response: FauxResponseFactory = (context, options, _state, model) => {
      for (const child of h.manager.runs.values()) if (child.session) {
        assert.strictEqual(child.session.modelRuntime, runtime); sdkSessions.add(child.record.runId);
      }
      assert.equal(model.id, 'reasoning'); assert.equal(options?.apiKey, 'parent-only-runtime-key');
      assert.equal(options?.reasoning, 'high');
      const text = JSON.stringify(context.messages);
      if (text.includes('BRIDGE_ROOT') && !text.includes('BRIDGE_NESTED')) {
        return fauxAssistantMessage(fauxToolCall('agent_start', { prompt: 'BRIDGE_NESTED', background: false }));
      }
      return fauxAssistantMessage(text.includes('BRIDGE_RESUME') ? 'resumed' : 'completed');
    };
    h.other.setResponses(Array(6).fill(response));
    const run = await h.manager.start({ type: 'bridge', prompt: 'BRIDGE_ROOT', background: false }, { ctx: h.ctx }, h.config);
    const done = await run.done.promise;
    assert.equal(done.state, 'completed', done.error);
    const nested = [...h.manager.runs.values()].find(child => child.record.parentRunId === run.record.runId)!;
    assert.ok(nested); assert.equal(nested.record.state, 'completed', nested.record.error);
    for (const child of [run, nested]) {
      assert.strictEqual(parentModelRuntime(child.parent.ctx), runtime); assert.ok(sdkSessions.has(child.record.runId));
      assert.equal(child.record.model, 'suite-model-router/auto');
    }
    assert.equal(run.record.modelSource, 'frontmatter'); assert.equal(nested.record.modelSource, 'inherited');
    // A retained pre-check manager can pass an existing execution to a newer runner
    // after reload. It must reject at SDK startup without requiring a new run shape.
    const calls = h.other.state.callCount;
    await assert.rejects(executeAgent({ ...run, parent: { ...run.parent,
      ctx: { ...run.parent.ctx, modelRegistry: registry } } }, () => assert.fail('must not load child resources'), () => {}, () => {}),
    /Pi compatibility error: ModelRegistry.runtime/);
    assert.equal(h.other.state.callCount, calls);
    const resumed = await h.manager.resume(run, 'BRIDGE_RESUME', new AbortController().signal);
    assert.equal((await resumed.done.promise).state, 'completed', resumed.record.error);
    assert.strictEqual(parentModelRuntime(resumed.parent.ctx), runtime); assert.ok(sdkSessions.has(resumed.record.runId));
    assert.ok(routes.includes(undefined) && routes.some(state => state !== undefined), 'router state remains branch-local and survives continuation');
    assert.equal(h.session.model?.id, 'offline'); assert.equal(h.faux.state.callCount, 0, 'parent selection/request state is not replaced');
  } finally { await h.cleanup(); }
});

/** Exercise the same native component used by the UI, keeping the complete value behind its row. */
function picker(ctx: ExtensionContext, choices: (string | undefined)[], seen: string[] = []): ExtensionContext {
  const custom: ExtensionUIContext['custom'] = async factory => new Promise((resolve, reject) => {
    Promise.resolve(factory(terminal(), ctx.ui.theme, getKeybindings() as never, resolve)).then(view => {
      for (const width of [40, 120]) {
        const lines = view.render(width);
        assert.ok(lines.every(line => visibleWidth(line) <= width)); assert.ok(lines.length <= 24);
      }
      seen.push(view.render(120).map(stripVTControlCharacters).join('\n'));
      const choice = choices.shift();
      if (choice === undefined) { view.handleInput?.('\x1b'); return; }
      let found = false;
      for (let i = 0; i < 200; i++) {
        if (view.render(120).some(line => (view as typeof view & {getSelectedItem?: () => {label: string} | null}).getSelectedItem?.()?.label.startsWith(choice) || stripVTControlCharacters(line).trim().startsWith(`→ ${choice}`))) { found = true; break; }
        view.handleInput?.('\x1b[B');
      }
      assert.ok(found, `Missing choice ${choice}`);
      if (view instanceof BrowserView) {
        const action = choices.shift();
        if (action === undefined) view.handleInput('\x1b');
        else chooseBrowserAction(view, action);
      } else view.handleInput?.('\r');
    }).catch(reject);
  });
  return { ...ctx, ui: { ...ctx.ui, custom } };
}

test('type writes edit each field at its source, retain unrelated latest settings and refuse invalid files', async () => {
  const root = agentDir(), project = join(root, '.pi', 'pi-suite.json'), user = join(root, 'pi-suite.json');
  try {
    await writeAgentType(root, 'Explore', {}, root); assert.equal(existsSync(user), false);
    mkdirSync(join(root, '.pi'), { recursive: true });
    writeFileSync(user, JSON.stringify({ ask: { timeout: 25 }, agents: { types: { Plan: { thinking: 'low' }, Explore: { model: 'user/model', thinking: 'low' } } } }));
    writeFileSync(project, JSON.stringify({ tasks: { reminders: false }, agents: { types: { Explore: { thinking: 'high' } } } }));
    assert.deepEqual(agentTypeLocations(root, 'Explore', root), { model: user, thinking: project });
    await writeAgentType(root, 'Explore', { model: 'chosen/model', thinking: 'medium' }, root);
    assert.equal(loadConfig(root, root).agents.types.Explore.model, 'chosen/model');
    assert.equal(loadConfig(root, root).agents.types.Explore.thinking, 'medium');
    const data = JSON.parse(readFileSync(user, 'utf8')); assert.equal(data.ask.timeout, 25); assert.equal(data.agents.types.Plan.thinking, 'low');
    assert.equal(JSON.parse(readFileSync(project, 'utf8')).tasks.reminders, false);
    await writeAgentType(root, 'Explore', {}, root);
    assert.deepEqual(loadConfig(root, root).agents.types.Explore, { thinking: 'low' }, 'deleting a project field exposes its user-level value');
    await writeAgentType(root, 'Explore', {}, root);
    assert.equal(loadConfig(root, root).agents.types.Explore, undefined);
    for (const invalid of ['{broken', '{"unknown":true}', '{"jobs":{"unknown":[]}}']) {
      writeFileSync(project, invalid); const before = readFileSync(user, 'utf8');
      await assert.rejects(() => writeAgentType(root, 'Explore', { model: 'chosen/model' }, root));
      assert.equal(readFileSync(project, 'utf8'), invalid); assert.equal(readFileSync(user, 'utf8'), before);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native model picker uses all authenticated models, clamps thinking choices and cancels the whole edit', { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    const seen: string[] = [], chosen = 'suite-model-test/reasoning';
    const ctx = { ...h.ctx, scopedModels: [{ model: h.ctx.model! }] };
    const changes = await chooseModelSettings(picker(ctx, [chosen, 'high'], seen), 'Models', {}, () => h.ctx.model);
    assert.deepEqual(changes, { model: chosen, thinking: 'high' });
    assert.ok(seen[0].includes(chosen));
    const plain = await chooseModelSettings(picker(ctx, ['suite-model-test/plain', 'off'], seen), 'Models', {}, () => h.ctx.model);
    assert.deepEqual(plain, { model: 'suite-model-test/plain', thinking: 'off' });
    assert.ok(!seen.at(-1)!.includes('high'));
    assert.equal(await chooseModelSettings(picker(ctx, [chosen, undefined]), 'Models', {}, () => h.ctx.model), undefined);
    const user = join(h.root, 'pi-suite.json'), project = join(h.root, '.pi', 'pi-suite.json');
    mkdirSync(join(h.root, '.pi'), { recursive: true });
    writeFileSync(user, JSON.stringify({ agents: { types: { Explore: { model: 'suite-model-test/plain' } } } }));
    writeFileSync(project, JSON.stringify({ agents: { types: { Explore: { model: chosen } } } }));
    const clearSeen: string[] = [], clear = picker(h.ctx, ['No override', 'off'], clearSeen);
    clear.ui.select = async () => 'Explore';
    await editTypeModel(clear, loadConfig(h.root, h.root), () => {});
    assert.equal(loadConfig(h.root, h.root).agents.types.Explore.model, 'suite-model-test/plain');
    assert.ok(!clearSeen.at(-1)!.includes('high'), 'clearing a project model previews the user model capabilities');
    const before = readFileSync(user, 'utf8'), cancel = picker(h.ctx, [chosen, undefined]);
    cancel.ui.select = async () => 'Explore';
    await editTypeModel(cancel, loadConfig(h.root, h.root), () => assert.fail('cancel must not reload or write'));
    assert.equal(readFileSync(user, 'utf8'), before);
    await h.loseAuth();
    const noAuth: string[] = [];
    await chooseModelSettings(picker(ctx, [undefined], noAuth), 'Models', {}, () => h.ctx.model);
    assert.ok(!noAuth[0].includes('suite-model-test/'));
  } finally { await h.cleanup(); }
});

test('model filtering keeps complete identities, native input focus, injected selection keys and clear/cancel semantics', { timeout: 15000 }, async () => {
  const h = await setup();
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, {
    'tui.select.confirm': 'ctrl+g', 'tui.select.cancel': 'ctrl+x', 'tui.select.down': 'ctrl+n',
    'tui.select.pageDown': 'ctrl+f',
  });
  let phase = 0;
  const navigation = new ViewerNavigation();
  const custom: ExtensionUIContext['custom'] = async factory => new Promise((done, reject) => {
    const tui = terminal();
    Promise.resolve(factory(tui, h.ctx.ui.theme, keys as never, done)).then(view => {
      const selected = () => (view as typeof view & { getSelectedItem: () => { value: string } | null }).getSelectedItem();
      const text = () => view.render(40).map(stripVTControlCharacters).join('\n');
      assert.equal(view.capturesViewportInput, true);
      if (phase === 0) {
        assert.equal(selected()?.value, 'suite-model-test/plain');
        (view as typeof view & { focused: boolean }).focused = true;
        assert.ok(view.render(40).some(line => line.includes(CURSOR_MARKER)), 'native Input owns the focused cursor');
        view.handleInput?.('suite-model-test dpanlys'); // Fuzzy provider + display name, not an ID prefix.
        assert.equal(selected()?.value, 'suite-model-test/reasoning');
        view.handleInput?.('\x15'); view.handleInput?.('no-such-model-zzz');
        assert.equal(selected(), null); assert.match(text(), /No matching items/);
        view.handleInput?.('\r'); assert.equal(phase, 0, 'empty results cannot confirm');
        view.handleInput?.('\x0e'); assert.equal(selected(), null, 'navigation on empty results is harmless');
        view.handleInput?.('\x15');
        assert.equal(selected()?.value, '', 'clearing search makes No override selectable');
        view.handleInput?.('\x0e'); assert.ok(selected()?.value);
        view.handleInput?.('\x06'); assert.ok(selected()?.value, 'injected page key pages the native list');
        Object.defineProperty(tui.terminal, 'rows', { value: 12, configurable: true });
        assert.ok(view.render(40).length <= 12);
        view.handleInput?.('\x15'); view.handleInput?.('dpanlys');
      } else if (phase === 1) {
        assert.doesNotMatch(text(), /Filter:/, 'thinking retains its simple native selector');
        view.handleInput?.('\x0e'); assert.equal(selected()?.value, 'off');
      } else if (phase === 2) {
        view.handleInput?.('No override'); assert.equal(selected()?.value, '');
      } else if (phase === 3) {
        assert.doesNotMatch(text(), /high/, 'cleared model uses inherited non-reasoning capabilities');
        assert.equal(selected()?.value, '');
      } else if (phase === 5) {
        view.handleInput?.('\x1b[D'); view.handleInput?.('\x1b[D');
        assert.equal(navigation.closed, false, 'model filtering owns its direction keys');
      } else if (phase === 6) {
        view.handleInput?.('\x1b[D'); view.handleInput?.('\x1b[D');
        assert.equal(navigation.closed, true, 'thinking selection closes the same viewing chain');
        phase++; return;
      }
      const cancel = phase++ === 4;
      view.handleInput?.(cancel ? '\x18' : '\x07');
    }).catch(reject);
  });
  const ctx = { ...h.ctx, ui: { ...h.ctx.ui, custom } };
  try {
    assert.deepEqual(await chooseModelSettings(ctx, 'Models', { model: 'suite-model-test/plain' }, () => h.ctx.model),
      { model: 'suite-model-test/reasoning', thinking: 'off' });
    assert.deepEqual(await chooseModelSettings(ctx, 'Models', {}, () => h.ctx.model), { model: undefined, thinking: undefined });
    assert.equal(await chooseModelSettings(ctx, 'Models', {}, () => h.ctx.model), undefined);
    assert.equal(phase, 5); assert.equal(h.session.model?.id, 'offline');
    assert.equal(await chooseModelSettings(ctx, 'Models', {}, () => h.ctx.model, navigation), undefined);
    assert.equal(phase, 7); assert.equal(h.session.model?.id, 'offline');
  } finally { await h.cleanup(); }
});

test('/subagents type edit applies to new tool launches without reload and leaves existing runs and explicit parameters intact', { timeout: 15000 }, async () => {
  const h = await setup(), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([async (_context, options, _state, model) => {
      assert.equal(model.id, 'offline'); entered.resolve(); await gate.promise;
      assert.equal(options?.signal?.aborted, false); return fauxAssistantMessage('original result');
    }]);
    const original = await h.manager.start({ type: 'Explore', prompt: 'old task', background: false }, { ctx: h.ctx }, h.config);
    await entered.promise;
    const ctx = picker(h.ctx, ['Explore · enabled', 'Model / thinking', 'suite-model-test/reasoning', 'high']);
    ctx.ui.select = async (_title, values) => values.find(value => value === 'Explore');
    await h.session.extensionRunner.getCommand('subagents')!.handler('types', ctx as ExtensionCommandContext);
    assert.equal(original.session?.model?.id, 'offline'); assert.equal(original.record.modelSource, 'inherited');
    h.other.setResponses([fauxAssistantMessage('new model result')]);
    h.faux.appendResponses([fauxAssistantMessage(fauxToolCall('agent_start', { type: 'Explore', prompt: 'new task', background: false })), fauxAssistantMessage('parent finished')]);
    await h.session.prompt('start the configured child');
    const updated = [...h.manager.runs.values()].find(run => run !== original && run.record.type === 'Explore')!;
    assert.equal(updated.record.state, 'completed', updated.record.error);
    assert.equal(updated.record.model, 'suite-model-test/reasoning'); assert.equal(updated.record.thinking, 'high');
    assert.equal(updated.record.modelSource, 'type');
    await updateAgentModel(h.manager, h.ctx, original.record.id, { model: 'suite-model-test/reasoning', thinking: 'high' });
    await updateAgentModel(h.manager, h.ctx, original.record.id, {});
    assert.equal(original.record.model, `${h.ctx.model!.provider}/offline`, 'clearing a live edit retains the type settings from its launch');
    const config = loadConfig(h.root, h.root);
    h.faux.appendResponses([fauxAssistantMessage('explicit result')]);
    const explicit = await h.manager.start({ type: 'Explore', prompt: 'override', background: false, model: `${h.ctx.model!.provider}/offline`, thinking: 'off' }, { ctx: h.ctx }, config);
    assert.equal((await explicit.done.promise).modelSource, 'parameter'); assert.equal(explicit.record.thinkingSource, 'parameter');
    await h.loseAuth();
    await assert.rejects(h.manager.start({ type: 'Explore', prompt: 'unavailable' }, { ctx: h.ctx }, config), /agents\.types\.Explore\.model.*Use an exact provider\/modelId/);
    gate.resolve(); assert.equal((await original.done.promise).state, 'completed');
  } finally { gate.resolve(); await h.cleanup(); }
});

test('individual model switches start at the next SDK request, restore launch choices and survive persisted resume', { timeout: 15000 }, async () => {
  const h = await setup(), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  try {
    h.faux.setResponses([async (_context, options, _state, model) => {
      assert.equal(model.id, 'offline'); entered.resolve(); await gate.promise;
      assert.equal(options?.signal?.aborted, false); return fauxAssistantMessage(fauxToolCall('read', { path: 'input.txt' }));
    }]);
    writeFileSync(join(h.root, 'input.txt'), 'tool result');
    const run = await h.manager.start({ prompt: 'switch after tool', background: false }, { ctx: h.ctx }, h.config);
    await entered.promise;
    await updateAgentModel(h.manager, h.ctx, run.record.id, { model: 'suite-model-test/reasoning', thinking: 'high' });
    assert.equal(run.controller.signal.aborted, false); assert.equal(run.session?.isStreaming, true);
    await updateAgentModel(h.manager, h.ctx, run.record.id, {});
    assert.equal(run.record.modelSource, 'inherited'); assert.equal(run.record.model, `${h.ctx.model!.provider}/offline`);
    await updateAgentModel(h.manager, h.ctx, run.record.id, { model: 'suite-model-test/reasoning', thinking: 'high' });
    const nextRequest: FauxResponseFactory = (_context, options, _state, model) => {
      assert.equal(model.id, 'reasoning'); assert.equal(options?.reasoning, 'high'); return fauxAssistantMessage('next request result');
    };
    h.other.setResponses([nextRequest, nextRequest]); gate.resolve();
    const done = await run.done.promise;
    assert.equal(done.state, 'completed', done.error); assert.equal(done.modelSource, 'individual');
    const saved = recordsIn(SessionManager.open(done.sessionFile!).getEntries()).find(record => record.runId === done.runId)!;
    assert.deepEqual(saved.individual, { model: 'suite-model-test/reasoning', thinking: 'high' });
    const restored = new AgentManager(async () => {}, async () => []);
    restored.restore([saved]);
    await updateAgentModel(restored, h.ctx, done.id, { model: 'suite-model-test/plain', thinking: 'off' });
    assert.equal(restored.get(done.id).record.model, done.model, 'editing a settled record does not rewrite its actual historical model');
    const successor = {...saved, runId: 'run_123456789abc', createdAt: new Date(Date.parse(saved.createdAt) + 1000).toISOString(), individual: undefined};
    restored.restore([successor]);
    await updateAgentModel(restored, h.ctx, done.id, {thinking: 'off'}, saved.runId);
    assert.deepEqual(restored.get(done.id, saved.runId).record.individual, {thinking: 'off'});
    assert.equal(restored.get(done.id).record.individual, undefined, 'editing an earlier run cannot spill into the latest run');
    const resumed = await h.manager.send(done.id, 'resume', { ctx: h.ctx }, h.config);
    assert.equal((await resumed.run.done.promise).state, 'completed'); assert.equal(resumed.run.record.modelSource, 'individual');
    assert.equal(h.session.model?.id, 'offline'); assert.equal(h.services.settingsManager.getDefaultModel(), undefined);
  } finally { gate.resolve(); await h.cleanup(); }
});

test('failed child resumes after collection with exact settings, tool history and separate run and session statistics', {timeout: 15000}, async () => {
  const h = await setup();
  try {
    writeFileSync(join(h.root, 'pi-suite.json'), JSON.stringify({runtime: {fallbackRetry: false}}));
    writeFileSync(join(h.root, 'input.txt'), 'PREVIOUS_TOOL_RESULT');
    const explicit = 'suite-model-test/reasoning', plain = 'suite-model-test/plain';
    h.config.agents.types.Explore = {model: plain, thinking: 'off'};
    const seen: string[] = [];
    const resume: FauxResponseFactory = (context, options, _state, model) => {
      seen.push(`${model.id}/${options?.reasoning ?? 'off'}`);
      assert.match(JSON.stringify(context.messages), /ORIGINAL_TASK.*PREVIOUS_TOOL_RESULT/);
      return fauxAssistantMessage('continued');
    };
    h.other.setResponses([fauxAssistantMessage(fauxToolCall('read', {path: 'input.txt'})),
      fauxAssistantMessage('partial', {stopReason: 'error', errorMessage: 'PROVIDER_REFUSED'}), resume, resume, resume, resume]);
    const first = await (await h.manager.start({type: 'Explore', model: 'Deep analysis', thinking: 'high', background: false,
      prompt: 'ORIGINAL_TASK'}, {ctx: h.ctx}, h.config)).done.promise;
    assert.equal(first.state, 'failed'); assert.equal(first.toolUses, 1);
    const {id} = first;
    h.manager.sweep(Date.now() + 610_000);
    h.manager.restore(recordsIn(SessionManager.open(first.sessionFile!).getEntries()));
    assert.deepEqual(h.manager.get(id).record.launch, {model: explicit, thinking: 'high'});
    const send = async () => (await h.manager.send(id, 'continue', {ctx: h.ctx}, h.config)).run.done.promise;
    const resumed = await h.manager.send(id, 'continue', {ctx: h.ctx}, h.config);
    assert.deepEqual(resumed.run.record.contextUsage, first.contextUsage);
    const second = await resumed.run.done.promise;
    assert.equal(second.state, 'completed', second.error); assert.equal(second.toolUses, 0);
    assert.equal(second.sessionFile, first.sessionFile); assert.notEqual(second.runId, first.runId);
    const invoke = (name: string, fields: object) => h.session.getToolDefinition(name)!.execute('test', {id, ...fields}, undefined, undefined, h.ctx as never);
    const progress = await invoke('agent_get', {detail: true});
    const {totals} = progress.details as {totals: typeof first};
    assert.equal(totals.toolUses, 1); assert.equal(totals.usage!.tokens.total, first.usage!.tokens.total + second.usage!.tokens.total);
    assert.equal(totals.elapsedMs, first.elapsedMs! + second.elapsedMs!);
    assert.match(JSON.stringify(progress.content), /session usage:/);
    await invoke('agent_send', {message: 'switch', model: plain});
    assert.equal((await h.manager.get(id).run!.done.promise).model, plain);
    assert.equal((await send()).modelSource, 'individual');
    await updateAgentModel(h.manager, h.ctx, id, {});
    assert.equal((await send()).thinking, 'high');
    assert.deepEqual(seen, ['reasoning/high', 'plain/off', 'plain/off', 'reasoning/high']);
    rmSync(first.sessionFile!);
    const missing = await send();
    assert.equal(missing.state, 'failed'); assert.match(missing.error!, /AGENT_HISTORY/);
    assert.equal(existsSync(first.sessionFile!), false);
    await h.loseAuth();
    await assert.rejects(send(), /MODEL_UNAVAILABLE.*launch model/);
  } finally { await h.cleanup(); }
});

test('Runs picker previews a saved override and applies it to a memory-only continuation', {timeout: 15000}, async () => {
  const h = await setup();
  try {
    writeFileSync(join(h.root, 'pi-suite.json'), JSON.stringify({runtime: {fallbackRetry: false}}));
    h.config.agents.persistSessions = false;
    h.faux.setResponses([fauxAssistantMessage('partial', {stopReason: 'error', errorMessage: 'PROVIDER_REFUSED'})]);
    const first = await (await h.manager.start({prompt: 'MEMORY_TASK', background: false}, {ctx: h.ctx}, h.config)).done.promise;
    assert.equal(first.sessionFile, undefined);
    const seen: string[] = [], chosen = 'suite-model-test/reasoning';
    const ctx = picker(h.ctx, [first.name, 'Model / thinking', chosen, 'high', undefined], seen);
    await h.session.extensionRunner.getCommand('subagents')!.handler('finished', ctx as ExtensionCommandContext);
    assert.match(seen.at(-1)!, /Next request:.*suite-model-test\/reasoning/);
    assert.equal(h.manager.get(first.id).record.model, first.model);
    h.other.setResponses([(context, options) => {
      assert.match(JSON.stringify(context.messages), /MEMORY_TASK/); assert.equal(options?.reasoning, 'high');
      return fauxAssistantMessage('continued');
    }]);
    const {run} = await h.manager.send(first.id, 'continue', {ctx: h.ctx}, h.config);
    await assert.rejects(h.manager.send(first.id, 'steer', {ctx: h.ctx}, h.config, {thinking: 'low'}), /only for resuming/);
    const done = await run.done.promise;
    assert.equal(done.state, 'completed', done.error); assert.equal(done.model, chosen);
  } finally { await h.cleanup(); }
});

test('transcript model editing closes its UI first and preserves the native reader when selection is cancelled', { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    h.faux.setResponses([fauxAssistantMessage('reader content\n'.repeat(60))]);
    const run = await h.manager.start({ prompt: 'long result', background: false }, { ctx: h.ctx }, h.config);
    assert.equal((await run.done.promise).state, 'completed');
    let phase = 0, opened = false, reader: DetailsView['reader'] | undefined, offset = 0;
    const custom: ExtensionUIContext['custom'] = async factory => new Promise((resolve, reject) => {
      assert.equal(opened, false, 'selectors must not nest inside transcript custom UI'); opened = true;
      let dispose: (() => void) | undefined;
      const done = (value: unknown) => { opened = false; dispose?.(); resolve(value as never); };
      Promise.resolve(factory(terminal(), h.ctx.ui.theme, getKeybindings() as never, done)).then(view => {
        dispose = (view as { dispose?: () => void }).dispose?.bind(view);
        for (const width of [40, 120]) assert.ok(view.render(width).every(line => visibleWidth(line) <= width));
        if (view instanceof BrowserView) {
          if (phase === 0) view.handleInput('\r'); else view.handleInput('\x1b');
          return;
        }
        if (phase++ === 0) {
          assert.ok(view instanceof DetailsView); reader = view.reader;
          reader.scroll(5); reader.query = 'reader'; offset = reader.offset;
          view.handleInput('c');
        } else if (phase === 2) view.handleInput?.('\x1b');
        else {
          assert.ok(view instanceof DetailsView); assert.equal(view.reader, reader);
          assert.equal(view.reader.offset, offset); assert.equal(view.reader.query, 'reader');
          view.handleInput('\x1b');
        }
      }).catch(reject);
    });
    const ctx = { ...h.ctx, ui: { ...h.ctx.ui, custom, select: async (title: string, values: string[]) => title === 'Select agent run' ? values[0] : 'Transcript' } };
    await h.session.extensionRunner.getCommand('subagents')!.handler('finished', ctx as ExtensionCommandContext);
    assert.equal(phase, 3); assert.equal(run.record.individual, undefined);
  } finally { await h.cleanup(); }
});
