import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { decodeWorkflowEntry } from '../../agents/workflow/entry.ts';
import { active, recordWorkspace, type AgentRecord } from '../../agents/types.ts';
import { goalPath, GoalStore } from '../../goal/store.ts';
import { schedulePath, ScheduleStore } from '../../agents/schedules/store.ts';
import { JobStore } from '../../jobs/store.ts';
import { errnoCode, type JobSummary } from '../../jobs/types.ts';
import { taskPath } from '../../tasks/index.ts';
import { cleanupTaskSnapshot } from '../../tasks/store.ts';
import { contains, inspect, pathKey, referenceKey, stamp } from './paths.ts';
import { identifyDirectory, locations, SESSION_ID, verifyDirectory, type Home } from './locations.ts';
import { addId, agentReferences, entries, legacyOwnerPath, readSessions, references, workflowReferences, type References } from './sessions.ts';
import type { Candidate } from './quarantine.ts';

type Group = {id: string; home?: Home; blockers: Set<string>; items: Map<string, Candidate>};
type ReferenceSource = {path: string; refs: References};

type PlannedGroup = {home: Home; items: Candidate[]; sessionIds: Set<string>};
type SidecarKind = 'tasks' | 'goals' | 'schedules';
type RecordKind = SidecarKind | 'jobs' | 'workflows';
type ReferenceTargetKind = 'jobs' | 'subagents' | 'workflows';
const possibleReferences: Record<RecordKind, readonly ReferenceTargetKind[]> = {
  tasks: ['jobs', 'subagents'], schedules: ['subagents'], goals: ['jobs', 'subagents', 'workflows'],
  jobs: ['jobs', 'subagents', 'workflows'], workflows: ['jobs', 'subagents', 'workflows'],
};

export async function orphanCandidates(directory: string, extraRoot?: string, occupied: ReadonlySet<string> = new Set(),
  liveReferences: readonly {owner: string; refs: References}[] = []): Promise<{groups: PlannedGroup[]; skipped: string[]; warnings: string[]}> {
  const agentDir = await realpath(directory), registry = await locations(agentDir);
  const sessions = await readSessions(agentDir, registry.sessions, registry.childRoots, extraRoot);
  const registryByOwner = new Map(registry.sessions.map(home => [home.id, home]));
  const groups = new Map<string, Group>(), byResource = new Map<string, Set<Group>>(), byPath = new Map<string, Group>();
  const ownersBySession = new Map<string, Group>(), knownIds = new Set(sessions.map(item => item.header.id));
  const sources: ReferenceSource[] = sessions.map(item => ({path: item.path, refs: item.refs}));
  const workspaces = new Set(sessions.map(item => item.header.cwd));
  const runs = new Map<string, AgentRecord>(), workflowOwners = new Map<string, string>();
  const unavailableWorkspaces = new Set<string>();
  const warnings: string[] = [], uncertainKinds = new Set<string>();

  async function inWorkspace<T>(workspace: string, read: () => Promise<T>): Promise<T | undefined> {
    const key = pathKey(workspace);
    if (unavailableWorkspaces.has(key)) return;
    try { return await read(); }
    catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error;
      // A removed checkout is not a missing session root. Keep its groups, but don't abort other workspaces.
      unavailableWorkspaces.add(key);
    }
  }

  async function readSidecar<T>(base: string, file: string, kind: SidecarKind, target: Group | undefined, read: () => Promise<T | null>) {
    try {
      const info = await inspect(base, file);
      if (!info) return;
      if (!info.isFile()) throw new Error(`Not a regular ${kind} file`);
      const data = await read();
      if (data == null) return;
      if (target) addItem(target, {base, path: file, kind, stamp: stamp(info)});
      return data;
    } catch (error) {
      retainUnreadable(kind, file, error, target);
    }
  }
  function retainUnreadable(kind: RecordKind, path: string, error: unknown, target?: Group) {
    // Preserve the owner (if known) and any candidates that may rely on this record for ownership or references.
    target?.blockers.add(`Unverified ${kind} file: ${path}`);
    for (const kindToKeep of possibleReferences[kind]) uncertainKinds.add(kindToKeep);
    warnings.push(`Skipped ${kind} file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }

  function group(id: string): Group {
    if (!SESSION_ID.test(id)) throw new Error(`Invalid cleanup owner: ${id}`);
    let result = groups.get(id);
    if (!result) { result = {id, home: registryByOwner.get(id), blockers: new Set(), items: new Map()}; groups.set(id, result); }
    return result;
  }
  function addResource(target: Group, id: string): void {
    const owners = byResource.get(id) ?? new Set(); owners.add(target); byResource.set(id, owners);
  }
  function claim(target: Group, path: string): string {
    const key = pathKey(path), old = byPath.get(key);
    if (old && old !== target) {
      const reason = `Conflicting owners of ${path}`; old.blockers.add(reason); target.blockers.add(reason);
    }
    byPath.set(key, target);
    return key;
  }
  function addItem(target: Group, item: Omit<Candidate, 'owner'>): void {
    target.items.set(claim(target, item.path), {...item, owner: target.id});
  }
  async function sidecar(target: Group, base: string, path: string, kind: string) {
    const info = await inspect(base, path);
    if (!info) return;
    if (kind === 'workflows' ? !info.isDirectory() : !info.isFile()) throw new Error(`Invalid ${kind} resource: ${path}`);
    const item = {base, path, kind, stamp: stamp(info)};
    addItem(target, item);
    return item;
  }
  function saveRun(run: AgentRecord) {
    const old = runs.get(run.runId);
    if (old && old.ownerSessionId !== run.ownerSessionId) throw new Error(`Conflicting owner for ${run.runId}`);
    runs.set(run.runId, run);
    if (!knownIds.has(run.ownerSessionId)) {
      addResource(group(run.ownerSessionId), run.id); addResource(group(run.ownerSessionId), run.runId);
    }
  }

  for (const home of registry.sessions) {
    // Keep all recorded source paths for fork protection, not just the latest file location.
    if (!knownIds.has(home.id)) claim(group(home.id), home.file);
    await inWorkspace(home.workspace.path, () => verifyDirectory(home.workspace));
    workspaces.add(home.workspace.path);
  }
  for (const item of sessions) {
    for (const run of item.agents.values()) saveRun(run);
    for (const workflow of item.workflows.values()) {
      for (const run of workflow.children) saveRun(run);
      if (!knownIds.has(workflow.ownerSessionId)) addResource(group(workflow.ownerSessionId), workflow.id);
    }
    if (!item.child) continue;
    const self: AgentRecord[] = [];
    for (const run of item.agents.values()) if (run.sessionFile && await referenceKey(run.sessionFile) === pathKey(item.path)) self.push(run);
    const owners = new Set(self.map(run => run.ownerSessionId));
    for (const id of owners) {
      const target = group(id);
      if (owners.size > 1 || registryByOwner.has(item.header.id)) {
        target.blockers.add(`Shared child session: ${item.path}`); continue;
      }
      if (knownIds.has(id)) continue;
      const oldChildOwner = ownersBySession.get(item.header.id);
      if (oldChildOwner && oldChildOwner !== target) {
        const reason = `Conflicting child session ID ${item.header.id}`;
        oldChildOwner.blockers.add(reason); target.blockers.add(reason); continue;
      }
      ownersBySession.set(item.header.id, target);
      if (self.some(run => active(run.state))) target.blockers.add(`Child has unfinished runs: ${item.path}`);
      addItem(target, {kind: 'subagents', path: item.path, base: item.base, stamp: item.stamp});
      // Legacy runs can prove an old default parent through an exact SDK filename and its header link.
      const parent = legacyOwnerPath(item, id);
      if (!target.home && parent && contains(join(agentDir, 'sessions'), parent) && isAbsolute(recordWorkspace(self[0]!))) {
        const root = await identifyDirectory(dirname(parent));
        const cwd = recordWorkspace(self[0]!);
        const workspace = await inWorkspace(cwd, () => identifyDirectory(cwd));
        if (workspace) {
          target.home = {id, file: parent, root, workspace}; claim(target, parent); workspaces.add(workspace.path);
        }
      }
    }
  }

  const workflowBase = join(agentDir, 'pi-suite', 'agents', 'workflows');
  for (const owner of await entries(agentDir, workflowBase)) {
    if (!SESSION_ID.test(owner.name)) continue;
    const path = join(workflowBase, owner.name);
    for (const run of await entries(agentDir, path)) {
      if (!/^wf_[a-f0-9]{12}$/.test(run.name)) continue;
      const folder = join(path, run.name), file = join(folder, 'run.json');
      let data;
      const refs = references();
      try {
        if (!(await inspect(agentDir, file))?.isFile()) throw new Error('Missing or invalid workflow record');
        data = decodeWorkflowEntry(JSON.parse(await readFile(file, 'utf8')));
        if (data.id !== run.name || data.ownerSessionId !== owner.name || pathKey(data.recordPath) !== pathKey(file)) {
          throw new Error('Mismatched workflow ownership');
        }
        workflowReferences(refs, data);
      } catch (error) {
        retainUnreadable('workflows', file, error, knownIds.has(owner.name) ? undefined : group(owner.name));
        continue;
      }
      if (workflowOwners.has(data.id)) throw new Error(`Duplicate workflow ID: ${data.id}`);
      workflowOwners.set(data.id, owner.name);
      sources.push({path: folder, refs});
      for (const child of data.children) saveRun(child);
      if (!knownIds.has(owner.name)) {
        const target = group(owner.name);
        if (data.status === 'running' || data.status === 'paused') target.blockers.add(`Workflow is not settled: ${data.id}`);
        await sidecar(target, agentDir, folder, 'workflows'); addResource(target, data.id);
      }
    }
  }

  const jobs = new JobStore(agentDir);
  const jobRecords: JobSummary[] = [];
  const seenJobs = new Set<string>();
  for await (const job of jobs.maintenanceHistory((path, error) => retainUnreadable('jobs', path, error))) {
    if (seenJobs.has(job.id)) throw new Error(`Duplicate job ID: ${job.id}`);
    seenJobs.add(job.id); jobRecords.push(job);
  }
  for (const job of jobRecords) {
    const owner = ownersBySession.get(job.ownerSessionId);
    const creatorRun = job.creator && runs.get(job.creator.runId);
    const creator = job.creator?.workflowId ? workflowOwners.get(job.creator.workflowId)
      : creatorRun && creatorRun.id === job.creator?.agentId ? creatorRun.ownerSessionId : undefined;
    const target = owner ?? (!knownIds.has(job.ownerSessionId) ? group(job.ownerSessionId) : undefined);
    const path = jobs.directory(job);
    if (job.creator) {
      const refs = references(); addId(refs, job.creator.runId); sources.push({path, refs});
    }
    if (!target) continue;
    if (job.creator && creator !== target.id) target.blockers.add(`Unverified job creator: ${job.id}`);
    try { jobs.assertRemovable(job); }
    catch (error) { target.blockers.add(`${job.id}: ${String(error)}`); }
    addItem(target, {kind: 'jobs', base: agentDir, path, stamp: stamp((await inspect(agentDir, path))!)});
    addResource(target, job.id);
  }

  const actor = (owner: string): Group | undefined => ownersBySession.get(owner) ?? (!knownIds.has(owner) ? group(owner) : undefined);
  const sessionCwds = new Map(sessions.map(session => [session.header.id, session.header.cwd]));
  for (const workspace of workspaces) {
    const listing = await inWorkspace(workspace, async () => {
      const base = await realpath(workspace);
      return {base, items: await entries(base, join(base, '.pi', 'tasks'))};
    });
    if (!listing) continue;
    const {base, items} = listing;
    for (const item of items) {
      const id = /^tasks-(.+)\.json$/.exec(item.name)?.[1];
      if (!id || !SESSION_ID.test(id)) continue;
      const file = taskPath(base, id), target = actor(id);
      const data = await readSidecar(base, file, 'tasks', target, () => cleanupTaskSnapshot(file));
      if (!data) continue;
      const refs = references();
      for (const task of data.tasks) {
        addId(refs, task.owner);
        for (const job of task.jobIds) addId(refs, job);
      }
      sources.push({path: file, refs});
      if (target) {
        const cwd = target.id === id ? target.home?.workspace.path : sessionCwds.get(id);
        const canonical = cwd && await inWorkspace(cwd, () => realpath(cwd));
        if (!canonical || pathKey(canonical) !== pathKey(base)) target.blockers.add(`Unverified task workspace: ${file}`);
      }
    }
  }
  const goals = join(agentDir, 'pi-suite', 'goals');
  for (const item of await entries(agentDir, goals)) {
    if (!item.name.startsWith('session-')) continue;
    const id = item.name.slice('session-'.length);
    if (!SESSION_ID.test(id)) continue;
    const file = goalPath(agentDir, id);
    const data = await readSidecar(agentDir, file, 'goals', actor(id), () => new GoalStore(file, id).snapshot());
    if (!data) continue;
    const refs = references();
    for (const entry of [...data.goal?.waitFor ?? [], ...data.goal?.reason?.wait?.waitFor ?? []]) addId(refs, entry);
    sources.push({path: file, refs});
  }
  const schedules = join(agentDir, 'pi-suite', 'agents', 'schedules');
  for (const item of await entries(agentDir, schedules)) {
    const id = /^(.+)\.json$/.exec(item.name)?.[1]; if (!id || !SESSION_ID.test(id)) continue;
    const file = schedulePath(agentDir, id);
    const data = await readSidecar(agentDir, file, 'schedules', actor(id), () => new ScheduleStore(file).snapshot());
    if (!data) continue;
    const refs = references();
    for (const entry of data.jobs) { addId(refs, entry.lastAgentId); addId(refs, entry.lastRunId); }
    sources.push({path: file, refs});
  }

  const normalized = new Map<string, string>(), liveProtected = new Set<Group>();
  async function protectReferences(refs: References, protect: (group?: Group) => void) {
    for (const ref of refs.paths) {
      let key = normalized.get(ref);
      if (!key) { key = await referenceKey(ref); normalized.set(ref, key); }
      protect(byPath.get(key) ?? byPath.get(pathKey(dirname(key))));
    }
    for (const ref of refs.ids) for (const target of byResource.get(ref) ?? []) protect(target);
  }
  for (const {owner, refs} of liveReferences) await protectReferences(refs, target => {
    if (target && target.id !== owner) liveProtected.add(target);
  });
  for (const {path, refs} of sources) await protectReferences(refs, target => {
    if (target && byPath.get(pathKey(path)) !== target) target.blockers.add(`Referenced by ${path}`);
  });
  const sessionIds = new Map<Group, Set<string>>();
  for (const [id, target] of ownersBySession) {
    let ids = sessionIds.get(target);
    if (!ids) sessionIds.set(target, ids = new Set([target.id]));
    ids.add(id);
  }
  const eligible: PlannedGroup[] = [], skipped: string[] = [];
  for (const target of groups.values()) {
    const ids = sessionIds.get(target) ?? new Set([target.id]);
    if (!target.items.size || liveProtected.has(target) || knownIds.has(target.id) || [...ids].some(id => occupied.has(id))) continue;
    if ([...target.items.values()].some(item => uncertainKinds.has(item.kind))) continue;
    if (target.home && unavailableWorkspaces.has(pathKey(target.home.workspace.path))) continue;
    if ([...ids].some(id => {
      const cwd = sessionCwds.get(id);
      return cwd && unavailableWorkspaces.has(pathKey(cwd));
    })) continue;
    if (!target.home) { target.blockers.add('No verified location for the missing main session'); }
    else if (await inspect(target.home.root.path, target.home.file)) target.blockers.add(`Owner path still exists: ${target.home.file}`);
    if (target.blockers.size || !target.home) skipped.push(`${target.id}: ${[...target.blockers].join('; ')}`);
    else eligible.push({home: target.home, items: [...target.items.values()], sessionIds: ids});
  }
  return {groups: eligible, skipped, warnings};
}
