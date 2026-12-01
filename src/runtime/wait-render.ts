import { displayNameOf } from './display-name.ts';
import { sanitizeText } from './text.ts';
import { toolRenderers, stateLine } from '../ui/tool-render.ts';
import { elapsedText } from '../ui/format.ts';
import type { WaitResult } from './wait.ts';

export const waitRenderers = toolRenderers<{ ids: string[] }, WaitResult>({
  call: args => ({ icon: '⟳', tone: 'accent', title: 'Wait', summary: `${args.ids?.length ?? 0} objects` }),
  collapsed: data => {
    const failed = [...data.results, ...data.others].filter(item => item.state === 'failed').length;
    return { icon: failed ? '✘' : '', tone: failed ? 'error' : undefined, title: 'Wait',
      summary: `${data.results.filter(item => item.settled).length}/${data.results.length} settled`,
      meta: [...failed ? [{ text: `${failed} failed`, tone: 'error' as const }] : [],
        ...data.reason !== 'condition' ? [{ text: `returned early: ${data.reason}`, tone: 'warning' as const }] : []] };
  },
  expanded: (data, _args, text) => {
    // Only rewrite the rendered identity; result bodies and read/send arguments keep their IDs.
    let display = text;
    const items = [...data.results, ...data.others].map(item => {
      const title = displayNameOf(item.id, item.runId), summary = sanitizeText(item.summary);
      const label = title === item.id ? summary : summary.replace(item.id, () => sanitizeText(title));
      if (label !== summary) display = display.replace(summary, () => label);
      return { title, label, state: item.state };
    });
    if (data.pending.length && data.reason !== 'condition') {
      display = display.replace(`pending: ${data.pending.join(', ')}`,
        () => `pending: ${data.pending.map(id => sanitizeText(displayNameOf(id))).join(', ')}`);
    }
    return [...items.map(({ title, state }) => ({ ...stateLine(state), title, meta: [{ text: state, tone: stateLine(state).tone! }] })),
      ...items.filter(item => item.state === 'failed').map(item => ({ label: 'error', value: item.label, tone: 'error' as const })), display];
  },
}, { timing: elapsedText });
