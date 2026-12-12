import type { ToolLine } from '../ui/tool-render.ts';
import type { Question, QuestionInput } from './schema.ts';

export type AgentQuestion = { name: string; questions: Question[] };
export type Exchange = { question: string; answer: string };

/** Keep the sender on its own line so a long name cannot push the question off screen. */
export function questionLines({ name, questions }: AgentQuestion, expanded: boolean): ToolLine[] {
  return [{ icon: '?', tone: 'warning', title: `${name} → Parent` }, ...questionRows(questions, expanded)];
}

export function questionRows(questions: QuestionInput[], expanded: boolean): ToolLine[] {
  return questions.flatMap((item, index) => [prompt(item.question, index, questions.length), ...expanded ? optionRows(item) : []]);
}

export function optionRows({ options, allowMultiple }: Pick<QuestionInput, 'options' | 'allowMultiple'>): ToolLine[] {
  return (options ?? []).map(item => {
    const option = typeof item === 'string' ? { title: item } : item;
    return { indent: 4, icon: allowMultiple ? '☐' : '○', tone: 'dim', title: option.title,
      titleTone: 'toolOutput', meta: [option.recommended ? 'Recommended' : '', option.description ?? ''] };
  });
}

export function prompt(question: string, index: number, count: number): ToolLine {
  return { indent: 2, icon: count > 1 ? `${index + 1}.` : '?', tone: 'accent', title: question };
}

export function exchangeLines(answers: Exchange[]): ToolLine[] {
  return answers.flatMap(({ question, answer }, index): ToolLine[] => [
    prompt(question, index, answers.length),
    { indent: 2, icon: '↳', tone: answer ? 'success' : 'dim', title: answer || 'unanswered', titleTone: answer ? 'toolOutput' : 'muted' },
  ]);
}
