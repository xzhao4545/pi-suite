// Schedule details/cancellation adapted from pi-subagents 0.23.0 (MIT).
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { pendingActions } from '../../ui/actions.ts';
import { browse, type BrowsePage } from '../../ui/browser.ts';
import { showDetails } from '../../ui/details.ts';
import type { Dock } from '../../ui/dock.ts';
import type { AgentScheduler } from './index.ts';
import type { DisplayClock } from '../../ui/format.ts';
import { scheduleText } from './format.ts';
import type { ScheduledAgent } from './store.ts';
import { field, part, plainDetailLines, section, statePart, type StructuredDetails } from '../../ui/structured-details.ts';

const details = (job: ScheduledAgent, timeText: DisplayClock): StructuredDetails => ({rows: [
  [part(job.name, 'heading')], field('ID:', part(job.id, 'id')), field('Type:', job.request.type),
  field('Schedule:', scheduleText(job.schedule, job.scheduleType, timeText), part(` (${job.scheduleType})`, 'meta')),
  field('Enabled:', statePart(job.enabled, job.enabled ? 'enabled' : 'disabled')), null,
  field('Next:', part(job.nextRun ? timeText(job.nextRun) : '—', 'meta')),
  field('Last:', part(job.lastRun ? timeText(job.lastRun) : '—', 'meta'), part(' ('), statePart(job.lastStatus ?? '—'), part(')')),
  field('Runs:', part(job.runCount, 'number')), field('Agent:', part(job.lastAgentId ?? '—', 'id')),
  job.lastError !== undefined ? field('Error:', part(job.lastError, 'error')) : undefined, null,
  section('Input'), job.request.prompt,
]});

export async function showSchedules(ctx: ExtensionContext, scheduler: AgentScheduler, dock: Dock, page: BrowsePage): Promise<void> {
  const pending = pendingActions(scheduler), {ui} = ctx;
  for (; !page.navigation?.closed;) {
    let action = 'details';
    const id = await browse(ctx, dock, { title: 'Subagents', state: page.state, pages: page.pages, navigation: page.navigation,
      selection: item => { const job = scheduler.list().find(job => job.id === item.value)!; return {name: job.name, id: job.id}; },
      pending, refreshOnTick: true, ticking: () => scheduler.list().some(job => job.enabled || job.lastStatus === 'running'),
      items: () => scheduler.list().map(job => {
        const label = `${job.name} · ${scheduleText(job.schedule, job.scheduleType, dock.clock)}`;
        return { value: job.id, status: job.lastStatus, label, description: job.request.type,
          search: `${job.id} ${label} ${job.schedule} ${job.request.type} ${job.request.prompt}`, details: () => details(job, dock.clock) };
      }),
      actions: (item, done) => [{ key: 'x', label: 'Cancel schedule', available: () => !pending.current(item.value), run: () => { action = 'cancel'; done(item.value); } }],
    });
    if (id === undefined || page.navigation?.closed) return;
    const job = scheduler.list().find(job => job.id === id);
    if (!job) continue;
    if (action === 'details') await showDetails(ctx, dock, job.name, details(job, dock.clock), 'text', page.navigation);
    else if (await ctx.ui.confirm(`Cancel "${job.name}"?`, plainDetailLines(details(job, dock.clock)).join('\n'))) {
      pending.run(job.id, 'cancelling', async () => {
        await scheduler.remove(job.id); ui.notify(`Cancelled: ${job.name}`);
      }, ui);
    }
  }
}
