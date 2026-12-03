import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getAgentDir, SettingsManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { AGENT_OWNER, WORKFLOW_OWNER } from '../../agents/registry.ts';
import { globals, key } from '../../jobs/registry.ts';
import { withJsonFileLock } from '../json-store.ts';
import { existingOwner, ownerBusy } from '../owner.ts';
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
  if (action !== 'list' && (ctx.mode !== 'tui' || !ctx.isIdle())) {
    throw new Error('Run this command from an idle Pi terminal.');
  }
  const occupied = () => {
    const ids = new Set([ctx.sessionManager.getSessionId()]);
    for (const dir of new Set([configuredAgentDir, agentDir])) {
      for (const key of [AGENT_OWNER, WORKFLOW_OWNER]) {
        const owner = existingOwner(key, dir);
        if (owner?.cleanupOwners) for (const id of owner.cleanupOwners()) ids.add(id);
        else if (ownerBusy(key, dir)) throw new Error('An older execution runtime cannot identify its active sessions. Restart Pi before cleanup.');
      }
    }
    const jobs = globals[key];
    if (jobs && (jobs.agentDir === agentDir || jobs.requestedAgentDir === configuredAgentDir)) {
      if (jobs.manager.cleanupOwners) for (const id of jobs.manager.cleanupOwners()) ids.add(id);
      else if (jobs.manager.hasOccupancy?.() !== false) throw new Error('An older Job runtime cannot identify its active sessions. Restart Pi before cleanup.');
    }
    return ids;
  };
  const root = maintenanceDir(agentDir);
  await inspect(agentDir, root);
  await withJsonFileLock(join(root, 'operation.lock'), 'CLEANUP', async () => {
    if (action === 'list') {
      const ids = await batches(agentDir);
      ctx.ui.notify(ids.length ? `Cleanup batches:\n${ids.join('\n')}` : 'No recoverable cleanup batches.', 'info');
    } else if (action === 'restore') {
      const result = await restore(agentDir, id!, occupied);
      report(ctx, `Restored ${result.restored} item(s)`, result.errors);
    } else {
      const custom = process.env.PI_CODING_AGENT_SESSION_DIR || SettingsManager.create(ctx.cwd, agentDir,
        {projectTrusted: ctx.isProjectTrusted()}).getSessionDir();
      const scope = custom ? resolve(ctx.cwd, custom) : undefined;
      const discovery = await orphanCandidates(agentDir, scope, occupied());
      const ready = [];
      const members = new Map<string, Set<string>>();
      const protectedGroup = (owner: string, protectedIds: ReadonlySet<string>) =>
        [...members.get(owner) ?? [owner]].some(id => protectedIds.has(id));
      if (discovery.groups.length) {
        // Recheck retained references as well as sources before the first mutation.
        const current = await orphanCandidates(agentDir, scope, occupied());
        const indexed = new Map(current.groups.map(group => [group.home.id, group]));
        const protectedIds = occupied();
        for (const group of discovery.groups) {
          const owner = group.home.id;
          members.set(owner, group.sessionIds);
          if (protectedGroup(owner, protectedIds)) continue;
          const prior = new Map(group.items.map(item => [pathKey(item.path), item]));
          const verified = indexed.get(group.home.id);
          if (!verified || verified.items.length !== prior.size || verified.items.some(item => {
            const expected = prior.get(pathKey(item.path));
            return !expected || !matches(item.stamp, expected.stamp);
          })) continue;
          // Legacy provenance would otherwise disappear after moving the first child.
          await rememberVerifiedHome(agentDir, verified.home);
          // Session files supply child ownership and creator proof for a later retry.
          members.set(owner, verified.sessionIds);
          ready.push(...verified.items.toSorted((a, b) => Number(a.kind === 'subagents') - Number(b.kind === 'subagents')));
        }
      }
      const result = await quarantine(agentDir, ready, owner => protectedGroup(owner, occupied()));
      report(ctx, `Quarantined ${result.moved} item(s)${result.ids.length ? ` · batch ${result.ids.join(', ')}` : ''}`, result.errors);
    }
  });
}

function report(ctx: ExtensionCommandContext, headline: string, errors: string[]): void {
  ctx.ui.notify(`${headline}.`, errors.length ? 'error' : 'info');
  for (const error of errors) ctx.ui.notify(sanitizeText(error), 'error');
}
