import { createReadStream, type Dirent } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CURRENT_SESSION_VERSION, parseSessionEntries, type SessionEntry, type SessionHeader } from '@earendil-works/pi-coding-agent';
import { AGENT_ENTRY, decodeAgentRecord } from '../../agents/records.ts';
import type { AgentRecord } from '../../agents/types.ts';
import { WORKFLOW_ENTRY_TYPE, decodeWorkflowEntry, type WorkflowEntryData } from '../../agents/workflow/entry.ts';
import { SESSION_ID, verifyDirectory, type Directory, type Home } from './locations.ts';
import { inspect, matches, pathKey, stamp, type FileStamp } from './paths.ts';

export type References = {paths: Set<string>; ids: Set<string>};
export const references = (): References => ({paths: new Set(), ids: new Set()});
export const addId = (refs: References, id: unknown) => {
  if (typeof id === 'string' && /^(?:(?:job|agent|run)_[a-f0-9]{8}|wf_[a-f0-9]{12})$/.test(id)) refs.ids.add(id);
};
export function addPath(refs: References, path: string | undefined): void {
  if (!path) return;
  if (!isAbsolute(path)) throw new Error(`Non-absolute history reference: ${path}`);
  refs.paths.add(pathKey(path));
}
export function agentReferences(refs: References, record: AgentRecord): void {
  addPath(refs, record.sessionFile); addId(refs, record.parentRunId);
}
export function workflowReferences(refs: References, record: WorkflowEntryData): void {
  addPath(refs, record.recordPath); addId(refs, record.resumedFrom);
  for (const child of record.children) agentReferences(refs, child);
}

export async function entries(base: string, path: string): Promise<Dirent[]> {
  const info = await inspect(base, path);
  if (!info) return [];
  if (!info.isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return readdir(path, {withFileTypes: true});
}
export type SavedSession = {path: string; base: string; header: SessionHeader; agents: Map<string, AgentRecord>;
  workflows: Map<string, WorkflowEntryData>; refs: References; stamp: FileStamp; child: boolean};

const idTools = new Set(['job_get', 'job_read', 'job_stop', 'job_write', 'agent_get', 'agent_read', 'agent_send', 'agent_stop']);
export function collectReferences(refs: References, entry: SessionEntry, path: string): void {
  if (entry.type === 'custom' && entry.customType === AGENT_ENTRY) agentReferences(refs, decodeAgentRecord(entry.data, path));
  else if (entry.type === 'custom' && entry.customType === WORKFLOW_ENTRY_TYPE) workflowReferences(refs, decodeWorkflowEntry(entry.data));
  else if (entry.type === 'message' && entry.message.role === 'assistant') assistantReferences(refs, entry.message);
}
export function assistantReferences(refs: References, message: Extract<Extract<SessionEntry, {type: 'message'}>['message'], {role: 'assistant'}>): void {
  for (const item of message.content) if (item.type === 'toolCall' && item.arguments) {
    const args = item.arguments;
    if (idTools.has(item.name)) { addId(refs, args.id); addId(refs, args.runId); }
    if (item.name === 'agent_workflow') addId(refs, args.resumeFromRunId);
    const ids = item.name === 'wait' ? args.ids : item.name === 'goal_wait' ? args.waitFor : undefined;
    if (Array.isArray(ids)) for (const id of ids) addId(refs, id);
  }
}
async function session(base: string, path: string, child: boolean): Promise<SavedSession> {
  const info = await inspect(base, path);
  if (!info?.isFile()) throw new Error(`Not a regular session file: ${path}`);
  const before = stamp(info), refs = references();
  let header: SessionHeader | undefined;
  const agents = new Map<string, AgentRecord>(), workflows = new Map<string, WorkflowEntryData>();
  const input = createReadStream(path, {encoding: 'utf8'});
  try {
    for await (const line of createInterface({input, crlfDelay: Infinity})) {
      if (!line.trim()) continue;
      const entry = parseSessionEntries(line)[0];
      if (!entry || typeof entry.type !== 'string') throw new Error(`Malformed JSONL: ${path}`);
      if (!header) {
        if (entry.type !== 'session' || typeof entry.id !== 'string' || !SESSION_ID.test(entry.id) || typeof entry.cwd !== 'string'
          || !isAbsolute(entry.cwd) || entry.version !== undefined && (!Number.isInteger(entry.version) || entry.version < 1 || entry.version > CURRENT_SESSION_VERSION)
          || entry.parentSession !== undefined && typeof entry.parentSession !== 'string') throw new Error(`Invalid session header: ${path}`);
        header = entry;
        addPath(refs, header.parentSession);
      } else if (entry.type === 'custom' && entry.customType === AGENT_ENTRY) {
        const record = decodeAgentRecord(entry.data, path);
        agentReferences(refs, record); agents.set(record.runId, record);
      } else if (entry.type === 'custom' && entry.customType === WORKFLOW_ENTRY_TYPE) {
        const record = decodeWorkflowEntry(entry.data);
        workflowReferences(refs, record); workflows.set(record.id, record);
      } else if (entry.type === 'message' && entry.message.role === 'assistant') assistantReferences(refs, entry.message);
    }
  } finally { input.destroy(); }
  if (!header || !matches(await inspect(base, path), before)) throw new Error(`Empty or changed session file: ${path}`);
  return {base, path, header, agents, workflows, refs, child, stamp: before};
}

export async function readSessions(agentDir: string, homes: Home[], childRoots: Directory[], extraRoot?: string): Promise<SavedSession[]> {
  const defaults = join(agentDir, 'sessions'), roots = new Map<string, {path: string; child: boolean}>();
  const add = (path: string, child: boolean) => {
    const key = pathKey(path), existing = roots.get(key);
    roots.set(key, {path, child: child || existing?.child === true});
  };
  const locations = [...homes.map(home => home.root), ...childRoots];
  for (const dir of locations) await verifyDirectory(dir);
  for (const item of await entries(agentDir, defaults)) {
    if (!item.isDirectory() && !item.isSymbolicLink() || item.name.startsWith('.')) continue;
    // Pi follows workspace-level aliases. Scan their canonical target once, never move through the alias.
    add(await realpath(join(defaults, item.name)), false);
  }
  for (const home of homes) add(home.root.path, false);
  if (extraRoot) add(await realpath(extraRoot), false);
  for (const item of [...roots.values()]) {
    const child = join(item.path, 'subagents');
    if (await inspect(item.path, child)) add(child, true);
  }
  for (const location of childRoots) add(location.path, true);
  const result: SavedSession[] = [];
  for (const {path, child} of roots.values()) {
    for (const entry of await entries(path, path)) if (entry.name.endsWith('.jsonl')) {
      result.push(await session(path, join(path, entry.name), child));
    }
  }
  return result;
}

/** A legacy child header supplies provenance only for Pi's standard, inspectable layout. */
export function legacyOwnerPath(child: SavedSession, owner: string): string | undefined {
  const parent = child.header.parentSession;
  if (child.child && parent && basename(child.base) === 'subagents' && pathKey(dirname(child.base)) === pathKey(dirname(parent))
    && basename(parent).endsWith(`_${owner}.jsonl`)) return parent;
}
