import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { formatSize, SessionManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { AGENT_ENTRY } from '../../src/agents/records.ts';
import type { AgentRecord } from '../../src/agents/types.ts';
import { createWorkflowFiles, WorkflowStore } from '../../src/agents/workflow/store.ts';
import type { WorkflowEntryData } from '../../src/agents/workflow/entry.ts';
import { goalPath, GoalStore } from '../../src/goal/store.ts';
import { schedulePath } from '../../src/agents/schedules/store.ts';
import { JobStore } from '../../src/jobs/store.ts';
import { acquireRuntime } from '../../src/jobs/runtime.ts';
import type { JobSummary } from '../../src/jobs/types.ts';
import { taskPath } from '../../src/tasks/index.ts';
import { emptyTasks } from '../../src/tasks/types.ts';
import { rememberChildRoot, rememberSession } from '../../src/runtime/cleanup/locations.ts';
import { orphanCandidates } from '../../src/runtime/cleanup/scan.ts';
import { enableCoordination, readOccupancy, SessionUse, withCoordination } from '../../src/runtime/cleanup/occupancy.ts';
import { registerSessionUse } from '../../src/runtime/cleanup/session-use.ts';
import { addId, references } from '../../src/runtime/cleanup/sessions.ts';
import { host } from '../support/host.ts';
import { testShell } from '../support/jobs.ts';

function conversation(cwd: string, dir: string, parentSession?: string) {
  const session = SessionManager.create(cwd, dir, {parentSession});
  session.appendMessage({role: 'user', content: 'fixture', timestamp: Date.now()});
  return session;
}
async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), {recursive: true}); await writeFile(path, JSON.stringify(value));
}

test('normal TUI cleanup silently keeps occupied sessions, quarantines other orphans and can restore them', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-suite-orphans-')));
  let disposeHost: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await disposeHost?.(); } finally { await rm(root, {recursive: true, force: true}); }
  });
  const agentDir = join(root, 'agent'), workspace = join(root, 'project'), other = join(root, 'other');
  await Promise.all([agentDir, workspace, other].map(path => mkdir(path)));
  const mainDir = join(agentDir, 'sessions', '--fixture--');
  const parent = conversation(workspace, mainDir), owner = parent.getSessionId(), parentFile = parent.getSessionFile()!;
  assert.equal(await rememberSession(agentDir, parent), true);
  const childDir = join(mainDir, 'subagents'), child = conversation(workspace, childDir, parentFile);
  const customDir = join(root, 'custom');
  const nested = conversation(other, customDir, child.getSessionFile());
  await rememberChildRoot(agentDir, customDir);
  const childRecord: AgentRecord = {version: 1, id: 'agent_12345678', runId: 'run_12345678', type: 'test', name: 'test', prompt: 'test',
    cwd: workspace, configCwd: workspace, ownerSessionId: owner, anchorEntryId: null, ancestors: [], background: true, state: 'completed',
    createdAt: new Date().toISOString(), persisted: true, model: 'test', modelSource: 'default', thinking: 'off', thinkingSource: 'default',
    sessionFile: child.getSessionFile()};
  child.appendCustomEntry(AGENT_ENTRY, childRecord);
  nested.appendCustomEntry(AGENT_ENTRY, {...childRecord, id: 'agent_87654321', runId: 'run_87654321', parentRunId: childRecord.runId,
    ancestors: [childRecord.runId], cwd: other, sessionFile: nested.getSessionFile()});

  const task = taskPath(workspace, owner), childTask = taskPath(other, nested.getSessionId());
  await writeJson(task, emptyTasks()); await writeJson(childTask, emptyTasks());
  const goal = goalPath(agentDir, owner), schedule = schedulePath(agentDir, owner);
  await new GoalStore(goal, owner).initialize(() => undefined);
  await writeJson(schedule, {version: 1, jobs: []});
  const workflow = createWorkflowFiles(owner, 'wf_123456781234', 'copy', agentDir);
  const wf: WorkflowEntryData = {...workflow, version: 1, id: 'wf_123456781234', name: 'fixture', status: 'completed', startTime: 1,
    ownerSessionId: owner, cwd: workspace, anchorEntryId: null, notified: true, children: [childRecord], progress: [], agentCount: 1,
    totalTokens: 0, totalToolCalls: 0, totalPausedMs: 0, replayedCount: 0};
  await new WorkflowStore(wf).save(wf);
  const jobs = new JobStore(agentDir);
  const key = process.platform === 'win32' ? other.replaceAll('\\', '/').toLowerCase() : other;
  const jobWorkspace = {root: other, key, hash: createHash('sha256').update(key).digest('hex')};
  const job: JobSummary = {schemaVersion: 1, id: jobs.allocate(jobWorkspace), workspace: jobWorkspace, ownerRuntimeId: 'fixture',
    ownerSessionId: child.getSessionId(), anchorEntryId: null, name: 'fixture', command: 'fixture', cwd: other, mode: 'pipe',
    state: 'completed', createdAt: new Date().toISOString(), exitCode: 0, cleanup: {state: 'not_required', scope: [], rootExited: true},
    creator: {agentId: childRecord.id, runId: childRecord.runId, ancestors: []}};
  await jobs.create(job);
  await writeFile(jobs.logPath(job, 'stdout'), 'x'.repeat(128 * 1024));
  const selected = [child.getSessionFile()!, nested.getSessionFile()!, task, childTask, goal, schedule, dirname(workflow.recordPath), jobs.directory(job)];
  const otherSession = conversation(workspace, mainDir), preserved = otherSession.getSessionFile()!;
  const foreignTask = taskPath(workspace, otherSession.getSessionId());
  const foreignData = {nextId: 2, tasks: [{id: '1', subject: 'Other task format', status: 'in_progress',
    blocks: [], blockedBy: [], createdAt: 1, updatedAt: 1, metadata: {}}]};
  await writeJson(foreignTask, foreignData);
  assert.deepEqual((await orphanCandidates(agentDir)).groups, []);

  const moved = join(mainDir, 'moved.jsonl');
  await copyFile(parentFile, moved); await rm(parentFile);
  assert.deepEqual((await orphanCandidates(agentDir)).groups, [], 'the owner is matched by ID, not by its old path');
  const fork = conversation(workspace, mainDir, parentFile);
  await rm(moved);
  assert.match((await orphanCandidates(agentDir)).skipped.join('\n'), /Referenced by/);
  await rm(fork.getSessionFile()!);
  await jobs.save({...job, cleanup: {...job.cleanup, state: 'unconfirmed'}});
  assert.match((await orphanCandidates(agentDir)).skipped.join('\n'), /Cannot delete an active or unconfirmed job/);
  await jobs.save(job);
  const detached = `${customDir}-offline`;
  await rename(customDir, detached);
  await assert.rejects(orphanCandidates(agentDir), /ENOENT|unavailable/);
  await rename(detached, customDir);

  const active = conversation(agentDir, mainDir), activeId = active.getSessionId();
  const activeTasks = taskPath(agentDir, activeId);
  await writeJson(activeTasks, emptyTasks());
  const {session, notices, dispose} = await host({root: agentDir, sessionManager: active});
  disposeHost = dispose;
  const command = session.extensionRunner.getCommand('suite')!;
  await rm(active.getSessionFile()!);
  const held = conversation(other, mainDir), heldId = held.getSessionId();
  assert.equal(await rememberSession(agentDir, held), true);
  const running = acquireRuntime(agentDir);
  assert.equal(running.mode, 'active');
  const heldJob = await running.manager.start({ownerSessionId: heldId, anchorEntryId: null, cwd: other, command: 'read line'}, testShell());
  await rm(held.getSessionFile()!);
  const ctx = {...session.extensionRunner.createContext(), isIdle: () => true} as ExtensionCommandContext;
  const missingWorkspace = join(root, 'removed-worktree'), unregisteredWorkspace = join(root, 'old-worktree');
  await mkdir(missingWorkspace); await mkdir(unregisteredWorkspace);
  const historical = conversation(unregisteredWorkspace, mainDir);
  await rm(unregisteredWorkspace, {recursive: true});
  const missingOwner = conversation(missingWorkspace, mainDir);
  await rememberSession(agentDir, missingOwner);
  const missingGoal = goalPath(agentDir, missingOwner.getSessionId());
  await new GoalStore(missingGoal, missingOwner.getSessionId()).initialize(() => undefined);
  await rm(missingOwner.getSessionFile()!);
  await rename(missingWorkspace, `${missingWorkspace}.offline`);
  const noticeStart = notices.length;
  const missingScan = await orphanCandidates(agentDir);
  assert.deepEqual(missingScan.warnings, []);
  assert.ok(!missingScan.groups.some(group => group.home.id === missingOwner.getSessionId()));
  await command.handler('cleanup', ctx);
  const missingNotices = notices.splice(noticeStart);
  assert.match(missingNotices[0]!.text, /Starting cleanup/);
  const missingBatch = /^Cleanup complete: Quarantined \d+ item\(s\) · \S+ · batch ([\w-]+)\.$/.exec(missingNotices[1]!.text);
  assert.ok(missingBatch, JSON.stringify(missingNotices));
  assert.equal(missingNotices.length, 2);
  await stat(missingGoal);
  await command.handler(`cleanup restore ${missingBatch[1]}`, ctx);
  await rm(historical.getSessionFile()!);
  await rename(`${missingWorkspace}.offline`, missingWorkspace);
  await rename(missingGoal, `${missingGoal}.fixture`);
  const independent = conversation(workspace, mainDir);
  await rememberSession(agentDir, independent);
  const independentGoal = goalPath(agentDir, independent.getSessionId());
  await new GoalStore(independentGoal, independent.getSessionId()).initialize(() => undefined);
  const independentFile = independent.getSessionFile()!;
  await rename(independentFile, `${independentFile}.fixture`);
  for (const file of [workflow.recordPath, join(jobs.directory(job), 'job.json')]) {
    const original = await readFile(file);
    await writeFile(file, 'broken JSON');
    const scan = await orphanCandidates(agentDir);
    assert.ok(scan.warnings.some(warning => warning.includes(file)));
    assert.ok(scan.groups.some(group => group.home.id === independent.getSessionId()));
    assert.ok(!scan.groups.some(group => group.home.id === owner));
    await writeFile(file, original);
  }
  const invalidTask = {...emptyTasks(), tasks: foreignData.tasks};
  await writeJson(foreignTask, invalidTask);
  await command.handler('cleanup', ctx);
  assert.match(notices.at(-1)!.text, /TASK_STORE_INVALID/);
  const partial = /Quarantined 1 item\(s\) · \S+ · batch ([\w-]+)/.exec(notices.at(-2)!.text);
  assert.ok(partial, JSON.stringify(notices));
  await assert.rejects(stat(independentGoal), {code: 'ENOENT'});
  assert.equal(await readFile(foreignTask, 'utf8'), JSON.stringify(invalidTask));
  await command.handler(`cleanup restore ${partial[1]}`, ctx);
  await stat(independentGoal);
  await rename(`${independentFile}.fixture`, independentFile);
  for (const file of selected) await stat(file);
  await writeJson(foreignTask, foreignData);
  await command.handler('cleanup', {...ctx, isIdle: () => false});
  assert.match(notices.at(-1)!.text, /idle Pi terminal/);
  for (const file of selected) await stat(file);
  let expectedBytes = 0;
  for (const file of selected) {
    const info = await stat(file);
    if (info.isFile()) expectedBytes += info.size;
    else for (const entry of await readdir(file, {withFileTypes: true, recursive: true})) {
      if (entry.isFile()) expectedBytes += (await stat(join(entry.parentPath, entry.name))).size;
    }
  }
  await command.handler('cleanup', ctx);
  const summary = notices.find(item => item.text.startsWith(`Cleanup complete: Quarantined ${selected.length} item(s) · ${formatSize(expectedBytes)} · batch `));
  assert.ok(summary, JSON.stringify(notices));
  const batch = /batch ([\w-]+)/.exec(summary.text)![1];
  for (const file of selected) await assert.rejects(stat(file), {code: 'ENOENT'});
  await stat(preserved); await stat(activeTasks); await stat(jobs.directory(heldJob));
  assert.equal(await readFile(foreignTask, 'utf8'), JSON.stringify(foreignData));
  assert.ok(!notices.some(notice => notice.text.includes(activeId) || notice.text.includes(heldId) || notice.text.includes(heldJob.id)));
  await command.handler('cleanup list', {...ctx, isIdle: () => false});
  assert.match(notices.at(-1)!.text, new RegExp(batch));
  // Simulate interruption before the first task move. The original manifest must
  // remain usable after a retry, including items that were already quarantined.
  await rename(join(dirname(task), '.pi-suite-quarantine', batch, basename(task)), task);
  const taskSize = (await stat(task)).size;
  await command.handler('cleanup', ctx);
  assert.equal(notices.at(-1)!.text, `Cleanup complete: Quarantined 1 item(s) · ${formatSize(taskSize)} · batch ${batch}.`);
  await assert.rejects(stat(task), {code: 'ENOENT'});
  await command.handler('cleanup', ctx);
  assert.equal(notices.at(-1)!.text, 'Cleanup complete: Quarantined 0 item(s) · 0B.');
  await writeFile(task, 'new data');
  await command.handler(`cleanup restore ${batch}`, ctx);
  assert.match(notices.at(-1)!.text, /Restore conflict/);
  assert.equal(await readFile(task, 'utf8'), 'new data');
  await rm(task);
  await command.handler(`cleanup restore ${batch}`, ctx);
  assert.match(notices.at(-1)!.text, /Restored 1 item/);
  await command.handler('cleanup list', ctx);
  assert.match(notices.at(-1)!.text, /No recoverable cleanup batches/);
  for (const file of selected) await stat(file);
  await running.manager.stop(heldJob.id);
  await command.handler('cleanup', ctx);
  assert.match(notices.at(-1)!.text, /Quarantined [1-9]\d* item/);
  await assert.rejects(stat(jobs.directory(heldJob)), {code: 'ENOENT'});
  await stat(activeTasks);
  assert.equal(basename(preserved).endsWith('.jsonl'), true);
});

test('coordinated cleanup quietly skips a remote binding and releases it on exit', {timeout: 20000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-suite-two-pi-')));
  const mainDir = join(root, 'sessions', '--fixture--');
  const x = conversation(root, mainDir), y = conversation(root, mainDir), b = conversation(root, mainDir);
  const z = conversation(root, mainDir);
  // A fork holds an in-memory parent link even after its own JSONL is removed.
  const referenced = conversation(root, mainDir, z.getSessionFile());
  await enableCoordination(root);
  for (const manager of [x, y, z]) {
    await rememberSession(root, manager);
    await writeJson(taskPath(root, manager.getSessionId()), emptyTasks());
  }
  const spawn = (path: string) => fork(fileURLToPath(new URL('../support/fixtures/cleanup-host.ts', import.meta.url)),
    [root, path], {execArgv: ['--experimental-transform-types'], stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  const a = spawn(x.getSessionFile()!), cleaner = spawn(b.getSessionFile()!), forked = spawn(referenced.getSessionFile()!);
  const procs = [a, cleaner, forked], exited = procs.map(proc => once(proc, 'exit'));
  t.after(async () => { for (const proc of procs) proc.kill(); await Promise.all(exited); await rm(root, {recursive: true, force: true}); });
  await Promise.all(procs.map(async proc => assert.deepEqual((await once(proc, 'message'))[0], {ready: true})));
  const run = async (action: string) => {
    const response = once(cleaner, 'message'); cleaner.send(action);
    const [result] = await response;
    assert.ok('notices' in result, JSON.stringify(result));
    return result.notices as {text: string}[];
  };
  const yHeader = await readFile(y.getSessionFile()!);
  for (const fixture of [x, y, z, referenced]) await rm(fixture.getSessionFile()!);
  const [starting, cleanup] = (await run('cleanup')).map(item => item.text);
  assert.match(starting!, /^Starting cleanup:/);
  assert.match(cleanup!, /^Cleanup complete: Quarantined 1 item\(s\) · \S+ · batch [\w-]+\.$/);
  const batch = /batch ([\w-]+)/.exec(cleanup!)![1];
  await stat(taskPath(root, x.getSessionId())); await stat(taskPath(root, z.getSessionId()));
  await assert.rejects(stat(taskPath(root, y.getSessionId())), {code: 'ENOENT'});
  assert.deepEqual((await run('cleanup')).map(item => item.text), [starting, 'Cleanup complete: Quarantined 0 item(s) · 0B.']);
  // Reopening the main session before a batch restore protects its sidecars.
  await writeFile(y.getSessionFile()!, yHeader);
  const reopened = spawn(y.getSessionFile()!), closeReopened = once(reopened, 'exit');
  procs.push(reopened); exited.push(closeReopened);
  assert.deepEqual((await once(reopened, 'message'))[0], {ready: true});
  assert.deepEqual((await run(`cleanup restore ${batch}`)).map(item => item.text), ['Restored 0 item(s).']);
  await assert.rejects(stat(taskPath(root, y.getSessionId())), {code: 'ENOENT'});
  reopened.send('quit'); await closeReopened;
  assert.deepEqual((await run(`cleanup restore ${batch}`)).map(item => item.text), ['Restored 1 item(s).']);
  await stat(taskPath(root, y.getSessionId()));
  a.send('quit'); assert.equal((await exited[0]!)[0], 0);
  assert.match((await run('cleanup')).at(-1)!.text, /^Cleanup complete: Quarantined [1-9]\d* item/);
  await assert.rejects(stat(taskPath(root, x.getSessionId())), {code: 'ENOENT'});
  await stat(taskPath(root, z.getSessionId()));
  forked.kill(); await exited[2];
  assert.match((await run('cleanup')).at(-1)!.text, /^Cleanup complete: Quarantined [1-9]\d* item/);
  await assert.rejects(stat(taskPath(root, z.getSessionId())), {code: 'ENOENT'});
  cleaner.send('quit'); assert.equal((await exited[1]!)[0], 0);
});

test('admission and reference publication wait for cleanup, then reject a vanished main session', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-suite-cleanup-race-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  await enableCoordination(root);
  const x = conversation(root, join(root, 'sessions'));
  const use = await SessionUse.register(root, 'other', async () => {});
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const lock = withCoordination(root, async db => {
    entered.resolve(); await finish.promise;
    assert.deepEqual([...readOccupancy(db).sources[0]!.refs.ids], []);
    await rm(x.getSessionFile()!);
  });
  await entered.promise;
  const refs = references(); addId(refs, 'job_12345678');
  const publishing = use.add(refs);
  const opening = assert.rejects(registerSessionUse(root, {sessionManager: x} as never), /disappeared before Suite/);
  finish.resolve(); await Promise.all([lock, publishing, opening]);
  assert.deepEqual(await withCoordination(root, db => [...readOccupancy(db).sources[0]!.refs.ids]), ['job_12345678']);
  await use.release();
});
