import { normalize, type AskParams, type AskResult, type Question, type Response } from '../ask/schema.ts';
import { selection } from '../ask/result.ts';
import { ToolError } from '../runtime/errors.ts';
import type { NotificationView } from '../runtime/notifications.ts';
import type { Execution } from './types.ts';

export function questionNotification(run: Execution): { text: string; view: NotificationView } {
  const { id, name } = run.record, state = 'waiting(parent)';
  const body = [...run.question!.questions.flatMap(question => [question.question, ...question.options.map(option => `${option.id}: ${option.title}`)]),
    `answer: agent_send({"id":"${id}","message":"…"})`].filter(Boolean).join('\n');
  // Keep the model's option IDs and reply syntax out of the human-readable view.
  return { text: `${id} ${name} ${state}\n${body}`, view: { title: 'Agent question', question: { name, questions: run.question!.questions } } };
}
export function questionText(run: Execution): string { return questionNotification(run).text; }
export async function askParent(run: Execution, params: AskParams, timeoutMs: number, changed: () => void, signal?: AbortSignal): Promise<{ result: AskResult; questions: Question[] }> {
  const questions = normalize(params), done = Promise.withResolvers<AskResult>();
  if (run.controller.signal.aborted || signal?.aborted) return { result: { status: 'cancelled' as const, responses: [] }, questions };
  const previous = run.record.state;
  const question = { params, questions, seen: false, finish: (result: AskResult) => {
    if (run.question !== question) return;
    run.question = undefined; done.resolve(result);
  } };
  run.question = question; run.record.state = 'waiting';
  const cancel = () => question.finish({ status: 'cancelled', responses: [] });
  run.controller.signal.addEventListener('abort', cancel, { once: true });
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = params.timeoutMs ?? timeoutMs;
  const timer = timeout ? setTimeout(() => question.finish({ status: 'timed_out', responses: [] }), timeout) : undefined;
  try {
    changed();
    const result = await done.promise;
    // Pi's tool terminate contract ends a turn without setting agent_settled.aborted. Preserve
    // the unanswered status so the manager cannot present an expired question as success.
    if (result.status !== 'answered') run.terminated = true;
    return { result, questions };
  }
  finally {
    clearTimeout(timer); signal?.removeEventListener('abort', cancel); run.controller.signal.removeEventListener('abort', cancel);
    if (run.question === question) run.question = undefined;
    if (run.record.state === 'waiting') run.record.state = previous;
    changed();
  }
}
function answer(question: Question, text: string | string[]): Response {
  if (Array.isArray(text) && !question.allowMultiple) throw new ToolError('INVALID_ANSWER', 'This is a single-choice question. Send one option ID, title, or text answer.');
  const inputs = Array.isArray(text) ? text : [text];
  const selected = inputs.map(input => question.options.filter(option => option.id === input || option.title === input));
  if (selected.every(matches => matches.length === 1) && inputs.length) {
    // Deduplicate IDs before building the paired title and ID lists.
    const options = [...new Map(selected.map(matches => matches[0]).map(option => [option.id, option])).values()];
    return { kind: 'selection', selections: options.map(option => option.title), optionIds: options.map(option => option.id) };
  }
  if (Array.isArray(text)) throw new ToolError('INVALID_ANSWER', 'The selection array needs valid choices. Send a nonempty array of exact option IDs or titles.');
  return { kind: 'freeform', text };
}
export function answerParent(run: Execution, message: string) {
  const questions = run.question!.questions;
  const inputs: unknown = questions.length > 1 ? JSON.parse(message)
    : [questions[0].allowMultiple && message.trim().startsWith('[') ? JSON.parse(message) : message];
  if (!Array.isArray(inputs) || inputs.length !== questions.length || inputs.some(input => typeof input !== 'string'
    && (!Array.isArray(input) || input.some(item => typeof item !== 'string')))) {
    throw new ToolError('INVALID_ANSWER', 'Answer shape does not match the questions. Send one string per question, or a string array for multiple selections.');
  }
  const responses = questions.map((question, index) => answer(question, inputs[index]));
  run.question!.finish({ status: 'answered', responses });
  // finish clears the pending form. Save the resolved choices, not the wire-format message.
  return responses.map((response, index) => ({ question: questions[index].question,
    answer: response.kind === 'selection' ? selection(questions[index], response) : response.text }));
}
