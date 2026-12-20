import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExtensionAPI, ExtensionContext, MessageRenderOptions, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent';
import { SessionBinding } from '../../src/runtime/binding.ts';
import { Notifications, type NotificationDetails } from '../../src/runtime/notifications.ts';
import { visibleWidth } from '@earendil-works/pi-tui';
import { askParent, answerParent, questionNotification } from '../../src/agents/questions.ts';
import { startRenderers, getRenderers, sendRenderers } from '../../src/agents/render.ts';
import type { Execution } from '../../src/agents/types.ts';
import { askToolResult } from '../../src/ask/result.ts';
import { askRenderers } from '../../src/ask/tool-render.ts';
import { waitRenderers } from '../../src/runtime/wait-render.ts';
import { notificationRenderer } from '../../src/runtime/notification-render.ts';

const theme = { fg: (_tone: string, text: string) => text } as Theme;
const options = (expanded: boolean): MessageRenderOptions => ({ expanded, outputPad: 2, keyText: () => '', keyHint: () => '' });
type Message = Parameters<typeof notificationRenderer>[0];
function lines(message: Message, expanded: boolean, width = 80): string[] {
  return notificationRenderer(message, options(expanded), theme)!.render(width).map(line => line.trimEnd());
}

test('in-run batches retain quiet events for the model without revealing them alongside results', () => {
  const binding = new SessionBinding();
  binding.bind({ sessionManager: { getSessionId: () => 'owner' }, isIdle: () => false } as unknown as ExtensionContext);
  const notices = new Notifications({} as ExtensionAPI, binding);
  const add = (id: string, title: string, state?: string) => notices.enqueue('owner', id, title, undefined, 'event', { title, state });
  const settle = () => {
    const entry = notices.beforeSettle({ type: 'agent_before_settle', outcome: 'completed', entries: [], continue: false,
      context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true } })!.entries![0];
    assert.ok(entry.type === 'custom_message');
    return { ...entry, role: 'custom' as const, timestamp: 0, details: entry.details as NotificationDetails };
  };
  add('job:a:update', 'Progress', 'running');
  assert.equal(settle().display, false);
  add('job:a:monitor', 'Monitor');
  add('job:a', 'Job result', 'completed');
  add('agent:b:run:result', 'Agent result', 'failed');
  add('workflow:c:result', 'Workflow result', 'completed');
  assert.equal(notices.pendingResults, 3);
  const batch = settle();
  assert.equal(batch.display, true); assert.equal(notices.pendingResults, 0);
  assert.match(JSON.stringify(batch.content), /Monitor/);
  assert.deepEqual(lines(batch, false), ['  2 results · completed', '  Agent result · failed']);
  assert.deepEqual(lines(batch, true), ['  Job result · completed', '  Agent result · failed', '  Workflow result · completed']);
});

test('notification captions stay on one line per visible segment and expansion shows their bodies', () => {
  const message: Message = {
    role: 'custom', customType: 'pi-suite:notification', display: true, timestamp: 0,
    content: ['job payload', 'control', 'agent payload'].map(text => ({ type: 'text', text })),
    details: { notificationVersion: 1, segments: [
      { requestId: 'job:1', source: 'event', view: { title: 'Job result', state: 'completed', meta: ['job_3fa1c2d0'], body: 'first\nsecond' } },
      { requestId: 'goal:1', source: 'goal-continuation' },
      { requestId: 'agent:1', source: 'event', view: { title: 'Agent result', state: 'failed', body: 'diagnostic' } },
    ] },
  };
  const job = '  Job result · completed · job_3fa1c2d0', agent = '  Agent result · failed';
  assert.deepEqual(lines(message, false), [job, agent]);
  assert.equal(lines(message, false, 18).length, 2);
  assert.deepEqual(lines(message, true), [job, '  first', '  second', agent, '  diagnostic']);
  assert.ok(Array.isArray(message.content));
  message.content.push({ type: 'text', text: 'more' });
  message.details!.segments.push({ requestId: 'job:2', source: 'event', view: { title: 'Job result', state: 'completed', body: 'more' } });
  assert.deepEqual(lines(message, false), ['  2 results · completed', agent]);
  assert.equal(lines(message, false, 15).length, 2);
  assert.deepEqual(lines(message, true), [job, '  first', '  second', agent, '  diagnostic', '  Job result · completed', '  more']);
});

test('child questions and resolved batch answers replay across notifications, tools and transcripts without wire syntax', async () => {
  const agent = { id: 'agent_00000001', runId: 'run_00000001', name: 'Review', state: 'running', promptSummary: 'Inspect' };
  const run = { record: agent, controller: new AbortController() } as unknown as Execution;
  const params = { questions: [
    { question: '验证哪些模块？', allowMultiple: true, options: [{ id: 'ui', title: '界面', description: '含中文' }, { id: 'db', title: '存储' }] },
    { question: '有什么限制？' },
  ] };
  const ask = askRenderers('Ask parent');
  const live = ask.renderCall!(params, theme, { state: {}, argsComplete: true, expanded: true } as Parameters<NonNullable<ToolRenderers['renderCall']>>[2]);
  assert.match(live.render(40).join('\n'), /验证哪些模块？[\s\S]*含中文[\s\S]*有什么限制？/);
  const pending = askParent(run, params, 0, () => {});
  const { text, view } = questionNotification(run);
  const notice: Message = { role: 'custom', customType: 'pi-suite:notification', display: true, timestamp: 0, content: text,
    details: { notificationVersion: 1, segments: [{ requestId: 'agent:1:ask', source: 'event', view }] } };
  const message = JSON.stringify([['ui', 'db'], '只读\n不写文件']);
  const answers = answerParent(run, message), { result, questions } = await pending;
  const wait = { reason: 'question', pending: [], results: [], others: [{ question: true, questionView: view.question, summary: text, id: agent.id }] };
  const render = (tool: ToolRenderers, details: unknown, expanded: boolean) => {
    const ctx = { state: {}, args: { message } } as Parameters<NonNullable<ToolRenderers['renderResult']>>[3];
    const body = tool.renderResult!({ content: [{type: 'text', text}], details }, {expanded, isPartial: false}, theme, ctx);
    return body.render(40).map(row => row.trimEnd()).join('\n');
  };
  assert.match(text, /ui: 界面[\s\S]*answer: agent_send/);
  for (const expanded of [false, true]) {
    const rows = lines(notice, expanded, 32);
    assert.ok(rows.every(row => visibleWidth(row) <= 32));
    for (const display of [rows.join('\n'), render(getRenderers, { agent, question: params }, expanded),
      render(startRenderers, { agent: { ...agent, id: 'agent_00000002', name: 'Other' }, wait }, expanded), render(waitRenderers, wait, expanded)]) {
      assert.match(display, /Review → Parent[\s\S]*验证哪些模块？[\s\S]*有什么限制？/);
      assert.equal(display.includes('含中文'), expanded);
      assert.doesNotMatch(display, /agent_send|waiting\(parent\)|ui: 界面/);
    }
    const reply = render(sendRenderers, {agent, action: 'answered', answers}, expanded);
    assert.match(reply, /Parent → Review/);
    if (expanded) assert.match(reply, /只读\n不写文件/);
    for (const display of [reply, render(askRenderers(), askToolResult(params, questions, result, 'parent').details, expanded)]) {
      assert.match(display, /验证哪些模块？[\s\S]*界面[\s\S]*存储[\s\S]*有什么限制？[\s\S]*只读[\s\S]*不写文件/);
      assert.doesNotMatch(display, /agent_|action:|"ui"|runId/);
    }
  }
});

test('a notification from history without a view still displays its text', () => {
  const message: Message = {
    role: 'custom', customType: 'pi-suite:notification', display: true, timestamp: 0,
    content: [{ type: 'text', text: 'old\nnotification' }],
    details: { notificationVersion: 1, segments: [{ requestId: 'job:1', source: 'event' }] },
  };
  for (const expanded of [false, true]) assert.deepEqual(lines(message, expanded), ['  old', '  notification']);
});
