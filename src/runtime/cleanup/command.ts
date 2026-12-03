import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { formatSize, getAgentDir, SettingsManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { AGENT_OWNER, WORKFLOW_OWNER } from '../../agents/registry.ts';
import { globals, key } from '../../jobs/registry.ts';
import { withJsonFileLock } from '../json-store.ts';
import { existingOwner, ownerBusy } from '../owner.ts';
import { sanitizeText } from '../text.ts';
import { maintenanceDir, rememberVerifiedHome } from './locations.ts';
import { inspect, matches, pathKey } from './paths.ts';
import { orphanCandidates } from './scan.ts';
import { batches, quarantine, quarantinedBytes, restore } from './quarantine.ts';
import { coordinated, enableCoordination, readOccupancy, withCoordination } from './occupancy.ts';

export async function cleanupCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const [action, id, extra] = args.trim().split(/\s+/);
  if (extra || action && !['restore', 'list', 'coordinate'].includes(action) || (action === 'restore') !== Boolean(id)) {
    throw new Error('Usage: /suite cleanup [list | restore <batch-id> | coordinate]');
  }
  const configuredAgentDir = getAgentDir();
  const agentDir = await realpath(configuredAgentDir);
  if (action !== 'list' && (ctx.mode !== 'tui' || !ctx.isIdle())) {
    throw new Error('Run this command from an idle Pi terminal.');
  }
  const occupied = (includeCurrent = true) => {
    const ids = new Set<string>();
    if (includeCurrent) ids.add(ctx.sessionManager.getSessionId());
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
  if (action === 'list') {
    const ids = await batches(agentDir);
    ctx.ui.notify(ids.length ? `Cleanup batches:\n${ids.join('\n')}` : 'No recoverable cleanup batches.', 'info');
    return;
  }
  const root = maintenanceDir(agentDir);
  await inspect(agentDir, root);
  if (action === 'coordinate') {
    if (occupied(false).size) throw new Error('Let background executions settle before enabling cleanup coordination.');
    await withJsonFileLock(join(root, 'operation.lock'), 'CLEANUP', () => enableCoordination(agentDir));
    ctx.ui.notify('Local cleanup coordination enabled. Reload Pi to register this session.', 'info');
    return;
  }
  if (!action) ctx.ui.notify('Starting cleanup: scanning for orphaned session data…', 'info');
  const online = await coordinated(agentDir);
  const custom = action === 'restore' ? undefined : process.env.PI_CODING_AGENT_SESSION_DIR || SettingsManager.create(ctx.cwd, agentDir,
    {projectTrusted: ctx.isProjectTrusted()}).getSessionDir();
  const scope = custom ? resolve(ctx.cwd, custom) : undefined;
  // Discovery does not block session admission or reference publication. Only the
  // authoritative rescan and filesystem moves share the coordination transaction.
  const discovery = action === 'restore' ? undefined : await orphanCandidates(agentDir, scope, occupied());
  const apply = async (remote?: ReturnType<typeof readOccupancy>) => {
    if (remote && !remote.local.has(ctx.sessionManager.getSessionId())) throw new Error('This session is not registered for coordinated cleanup. Reload Pi and retry.');
    const protectedIds = () => new Set([...occupied(), ...remote?.held ?? []]);
    if (action === 'restore') {
      const result = await restore(agentDir, id!, protectedIds);
      report(ctx, `Restored ${result.restored} item(s)`, result.errors);
    } else {
      if (!discovery!.groups.length) return {ids: [], moved: [], errors: [], warnings: discovery!.warnings};
      const verified = await orphanCandidates(agentDir, scope, protectedIds(), remote?.sources);
      const candidates = new Map(discovery!.groups.map(group => [group.home.id, group]));
      const ready = [];
      const members = new Map<string, Set<string>>();
      for (const group of verified.groups) {
        const owner = group.home.id, first = candidates.get(owner);
        if (!first) continue;
        const prior = new Map(first.items.map(item => [pathKey(item.path), item]));
        if (group.items.length !== prior.size || group.items.some(item => {
          const expected = prior.get(pathKey(item.path));
          return !expected || !matches(item.stamp, expected.stamp);
        })) continue;
        await rememberVerifiedHome(agentDir, group.home);
        // Session files supply child ownership and creator proof for a later retry.
        members.set(owner, group.sessionIds);
        ready.push(...group.items.toSorted((a, b) => Number(a.kind === 'subagents') - Number(b.kind === 'subagents')));
      }
      const result = await quarantine(agentDir, ready, owner => {
        const ids = protectedIds();
        return [...members.get(owner)!].some(id => ids.has(id));
      });
      return {...result, warnings: verified.warnings};
    }
  };
  const result = online ? await withCoordination(agentDir, db => apply(readOccupancy(db)))
    : await withJsonFileLock(join(root, 'operation.lock'), 'CLEANUP', async () => {
      if (await coordinated(agentDir)) throw new Error('Cleanup coordination was enabled. Reload Pi and retry.');
      return apply();
    });
  if (!result) return;
  // Size is for display only: don't hold the coordination lock while walking moved directories.
  let size: string;
  try { size = formatSize(await quarantinedBytes(result.moved)); }
  catch (error) {
    size = 'size unavailable';
    result.warnings.push(`Could not measure quarantined data: ${String(error)}`);
  }
  const batch = result.ids.length ? ` · batch ${result.ids.join(', ')}` : '';
  report(ctx, `Cleanup complete: Quarantined ${result.moved.length} item(s) · ${size}${batch}`, result.errors, result.warnings);
}

function report(ctx: ExtensionCommandContext, headline: string, errors: string[], warnings: string[] = []): void {
  ctx.ui.notify(`${headline}.`, errors.length ? 'error' : 'info');
  for (const warning of warnings) ctx.ui.notify(sanitizeText(warning), 'warning');
  for (const error of errors) ctx.ui.notify(sanitizeText(error), 'error');
}
