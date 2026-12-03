import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { SessionManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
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
  const selected = [child.getSessionFile()!, nested.getSessionFile()!, task, childTask, goal, schedule, dirname(workflow.recordPath), jobs.directory(job)];
  const otherSession = conversation(workspace, mainDir), preserved = otherSession.getSessionFile()!;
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
  await command.handler('cleanup', {...ctx, isIdle: () => false});
  assert.match(notices.at(-1)!.text, /idle Pi terminal/);
  for (const file of selected) await stat(file);
  await command.handler('cleanup', ctx);
  const summary = notices.find(item => item.text.includes(`Quarantined ${selected.length} item(s)`));
  assert.ok(summary, JSON.stringify(notices));
  const batch = /batch ([\w-]+)/.exec(summary.text)![1];
  for (const file of selected) await assert.rejects(stat(file), {code: 'ENOENT'});
  await stat(preserved); await stat(activeTasks); await stat(jobs.directory(heldJob));
  assert.ok(!notices.some(notice => notice.text.includes(activeId) || notice.text.includes(heldId) || notice.text.includes(heldJob.id)));
  await command.handler('cleanup list', {...ctx, isIdle: () => false});
  assert.match(notices.at(-1)!.text, new RegExp(batch));
  // Simulate interruption before the first task move. The original manifest must
  // remain usable after a retry, including items that were already quarantined.
  await rename(join(dirname(task), '.pi-suite-quarantine', batch, basename(task)), task);
  await command.handler('cleanup', ctx);
  assert.match(notices.at(-1)!.text, new RegExp(`Quarantined 1 item\\(s\\) · batch ${batch}`));
  await assert.rejects(stat(task), {code: 'ENOENT'});
  await command.handler('cleanup', ctx);
  assert.equal(notices.at(-1)!.text, 'Quarantined 0 item(s).');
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
