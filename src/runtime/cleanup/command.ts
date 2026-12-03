import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getAgentDir, SettingsManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { AGENT_OWNER, WORKFLOW_OWNER } from '../../agents/registry.ts';
import { globals, key } from '../../jobs/registry.ts';
import { withJsonFileLock } from '../json-store.ts';
import { ownerBusy } from '../owner.ts';
import { sanitizeText } from '../text.ts';
import { maintenanceDir, rememberVerifiedHome } from './locations.ts';
import { inspect, matches, pathKey } from './paths.ts';
import { orphanCandidates } from './scan.ts';
import { batches, quarantine, restore } from './quarantine.ts';

export async function cleanupCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const [action, id, extra] = args.trim().split(/\s+/);
  if (extra || action && action !== 'restore' && action !== 'list' || action === 'restore' && !id || action === 'list' && id) {
    throw new Error('Usage: /suite cleanup [list | restore <batch-id>]');
  }
  const configuredAgentDir = getAgentDir();
  const agentDir = await realpath(configuredAgentDir);
  if (process.env.PI_SUITE_MAINTENANCE !== '1' || ctx.mode !== 'tui' || ctx.sessionManager.getSessionFile() !== undefined || !ctx.isIdle()) {
    throw new Error('Close other Pi instances using this storage, then start an idle TUI with PI_SUITE_MAINTENANCE=1 and pi --no-session.');
  }
  const jobs = globals[key];
  if ([configuredAgentDir, agentDir].some(dir => ownerBusy(AGENT_OWNER, dir) || ownerBusy(WORKFLOW_OWNER, dir))
    || jobs && (typeof jobs.manager?.hasOccupancy !== 'function' || jobs.manager.hasOccupancy())) {
    throw new Error('An execution runtime in this process is still occupied. Shut down Pi normally before using cleanup.');
  }
  const root = maintenanceDir(agentDir);
  await inspect(agentDir, root);
  await withJsonFileLock(join(root, 'operation.lock'), 'CLEANUP', async () => {
    if (action === 'list') {
      const ids = await batches(agentDir);
      ctx.ui.notify(ids.length ? `Cleanup batches:\n${ids.join('\n')}` : 'No recoverable cleanup batches.', 'info');
    } else if (action === 'restore') {
      const result = await restore(agentDir, id!);
      report(ctx, `Restored ${result.restored} item(s)`, [], result.errors);
    } else {
      const custom = process.env.PI_CODING_AGENT_SESSION_DIR || SettingsManager.create(ctx.cwd, agentDir,
        {projectTrusted: ctx.isProjectTrusted()}).getSessionDir();
      const scope = custom ? resolve(ctx.cwd, custom) : undefined;
      const discovery = await orphanCandidates(agentDir, scope);
      const skipped = new Set(discovery.skipped);
      const ready = [];
      if (discovery.groups.length) {
        // Recheck retained references as well as sources before the first mutation.
        const current = await orphanCandidates(agentDir, scope);
        for (const reason of current.skipped) skipped.add(reason);
        const indexed = new Map(current.groups.map(group => [group.home.id, group]));
        for (const group of discovery.groups) {
          const prior = new Map(group.items.map(item => [pathKey(item.path), item]));
          const verified = indexed.get(group.home.id);
          if (!verified || verified.items.length !== prior.size || verified.items.some(item => {
            const expected = prior.get(pathKey(item.path));
            return !expected || !matches(item.stamp, expected.stamp);
          })) { skipped.add(`${group.home.id}: Cleanup scope changed during scan`); continue; }
          // Legacy provenance would otherwise disappear after moving the first child.
          await rememberVerifiedHome(agentDir, verified.home);
          // Session files supply child ownership and creator proof for a later retry.
          ready.push(...verified.items.toSorted((a, b) => Number(a.kind === 'subagents') - Number(b.kind === 'subagents')));
        }
      }
      const result = await quarantine(agentDir, ready);
      report(ctx, `Quarantined ${result.moved} item(s)${result.ids.length ? ` · batch ${result.ids.join(', ')}` : ''}`, [...skipped], result.errors);
    }
  });
}

function report(ctx: ExtensionCommandContext, headline: string, skipped: string[], errors: string[]): void {
  ctx.ui.notify(`${headline}; ${skipped.length} owner group(s) skipped; ${errors.length} failure(s).`, errors.length ? 'error' : 'info');
  for (const reason of skipped) ctx.ui.notify(sanitizeText(reason), 'warning');
  for (const error of errors) ctx.ui.notify(sanitizeText(error), 'error');
}
