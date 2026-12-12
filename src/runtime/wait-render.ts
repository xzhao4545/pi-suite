import { displayNameOf } from './display-name.ts';
import { questionLines, questionRows } from '../ask/exchange.ts';
import { toolRenderers, type ToolExpandedRow } from '../ui/tool-render.ts';
import { elapsedText } from '../ui/format.ts';
import type { Settlement, WaitResult } from './wait.ts';

const nameOf = (item: Settlement) => item.questionView?.name ?? displayNameOf(item.id, item.runId);

/** Foreground starts can also be interrupted by questions from unrelated children. */
export function waitQuestions(wait: WaitResult, expanded: boolean, callerId?: string) {
  return [...wait.results, ...wait.others].flatMap(item => !item.questionView ? []
    : item.id === callerId ? questionRows(item.questionView.questions, expanded) : questionLines(item.questionView, expanded));
}

export const waitRenderers = toolRenderers<{ ids: string[] }, WaitResult>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Wait', summary: `${args.ids?.length ?? 0} objects` }),
  collapsed: data => {
    const failed = [...data.results, ...data.others].filter(item => item.state === 'failed').length;
    const preview = waitQuestions(data, false);
    return { icon: failed ? '✘' : '', tone: failed ? 'error' : undefined, title: 'Wait', preview,
      summary: `${data.results.filter(item => item.settled).length}/${data.results.length} settled`,
      meta: [...failed ? [{ text: `${failed} failed`, tone: 'error' as const }] : [],
        ...data.reason !== 'condition' && !(data.reason === 'question' && preview.length)
          ? [{ text: `returned early: ${data.reason}`, tone: 'warning' as const }] : []] };
  },
  expanded: data => {
    // Render each settlement once. Never search/replace inside a sibling's output or a read/send argument.
    const rows = (items: Settlement[]) => items.flatMap((item): ToolExpandedRow[] => {
      if (item.questionView) return questionLines(item.questionView, true);
      const label = item.summary.replace(item.id, () => nameOf(item));
      return item.state === 'failed' ? [{ label: 'error', value: label, tone: 'error' }] : [label];
    });
    return [...rows(data.results), ...data.others.length ? ['also:', ...rows(data.others)] : [],
      ...data.pending.length && data.reason !== 'condition' ? [{ label: 'pending', value: data.pending.map(id => {
        const item = data.results.find(result => result.id === id);
        return item ? nameOf(item) : displayNameOf(id);
      }).join(', ') }] : []];
  },
}, { timing: elapsedText });
