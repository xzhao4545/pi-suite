import { Text } from '@earendil-works/pi-tui';
import { toolRenderers, stateLine } from '../ui/tool-render.ts';
import { optionRow } from './render.ts';
import { exchangeLines, optionRows, prompt, questionRows } from './exchange.ts';
import { selection, type AskDetails } from './result.ts';
import { normalize, type AskParams, type Question } from './schema.ts';

// Compatibility is display-only: persisted context can be read here without
// widening the current schema/Question or normalizing it back into a live request.
type HistoricalQuestion = Question & { context?: string };
type Details = AskDetails & { context?: string; source?: 'parent' };
export function askRenderers(title = 'Ask') {
  return toolRenderers<AskParams, Details>({
    call: args => ({ icon: '?', tone: 'warning', title, summary: args.question,
      preview: args.questions?.map((item, index, all) => prompt(item.question ?? '', index, all.length)) }),
    expandedCall: args => args.questions ? questionRows(args.questions, true) : optionRows(args),
    collapsed: data => {
      const questions = 'questions' in data ? data.questions : [{ question: data.question!, options: data.options }];
      const responses = 'answers' in data ? data.answers.map(answer => answer.response) : [data.response];
      return { ...stateLine(data.status), title: data.source === 'parent' ? 'Ask parent' : title,
        meta: [...data.status !== 'answered' ? [data.status] : [],
          ...data.status === 'timed_out' || data.status === 'skipped' ? [{ text: 'not consent', tone: 'warning' as const }] : [],
          ...responses.some(response => response?.autoSelected) ? ['auto-selected'] : []],
        preview: data.status === 'cancelled' ? undefined : exchangeLines(questions.map((question, index) => {
          const response = responses[index];
          return { question: question.question, answer: response?.kind === 'selection' ? selection(question, response) : response?.text ?? '' };
        })) };
    },
    expanded: (data, args, _text, theme) => {
      const questions: HistoricalQuestion[] = 'questions' in data ? data.questions : normalize({ ...args, question: data.question,
        options: data.options });
      const responses = 'answers' in data ? data.answers.map(answer => answer.response) : [data.response];
      return [...data.status !== 'answered' ? [{ label: 'state', value: data.status, tone: stateLine(data.status).tone }] : [],
        ...data.status === 'timed_out' || data.status === 'skipped' ? [{ label: 'consent', value: 'not consent', tone: 'warning' as const }] : [],
        ...data.source && data.status !== 'answered' ? [{ label: 'source', value: data.source }] : [],
        ...'heading' in data && data.heading ? [{ icon: '', title: data.heading }] : [],
        ...questions.flatMap((question, index) => {
          const response = responses[index];
          // Use the live form's markers; the transcript has no editing focus.
          const selected = new Set(response?.kind === 'selection' ? response.optionIds : []);
          const draft = { selected, text: response?.text ?? '', customSelected: Boolean(response?.text) };
          const context = 'questions' in data ? question.context : data.context;
          return [{ icon: '?', tone: 'accent' as const, title: question.question }, ...context ? [{ label: 'context', value: context }] : [],
            ...question.options.flatMap(option => [new Text(optionRow(theme, question, draft, option, false), 0, 0),
              ...option.description ? [{ label: 'description', value: option.description }] : []]),
            ...response?.text ? [new Text(optionRow(theme, question, draft, undefined, false), 0, 0)] : [],
            ...response?.comment ? [{ label: 'comment', value: response.comment }] : [],
            ...response?.autoSelected ? [{ label: 'source', value: 'auto-selected · not consent', tone: 'warning' as const }] : [],
            ...response ? [] : [{ label: 'answer', value: 'unanswered', tone: 'warning' as const }]];
        })];
    },
  });
}
