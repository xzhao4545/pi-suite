import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { maintenanceDir, SESSION_ID } from './locations.ts';
import { contains, inspect, matches, pathKey, type FileStamp } from './paths.ts';

export type Candidate = {owner: string; path: string; base: string; kind: string; stamp: FileStamp};
const batchId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const schema = Type.Object({version: Type.Literal(1), id: Type.String({pattern: batchId.source}), items: Type.Array(Type.Object({
  owner: Type.String({pattern: SESSION_ID.source}), path: Type.String(), base: Type.String(), kind: Type.String(),
  stamp: Type.Object({dev: Type.Number(), ino: Type.Number(), size: Type.Number(), mtimeMs: Type.Number(), birthtimeMs: Type.Number()}),
}))});
type Batch = Static<typeof schema>;
const logDir = (agentDir: string) => join(maintenanceDir(agentDir), 'batches');
const stash = (id: string, path: string) => join(dirname(path), '.pi-suite-quarantine', id, basename(path));

function validate(agentDir: string, value: unknown): Batch {
  if (!Value.Check(schema, value)) throw new Error('Invalid cleanup batch manifest');
  const paths = new Set<string>();
  for (const item of value.items) {
    const path = pathKey(item.path), base = pathKey(item.base), agent = pathKey(agentDir);
    if (!isAbsolute(item.path) || !isAbsolute(item.base) || path === base || paths.has(path) || !contains(base, path)) {
      throw new Error(`Invalid cleanup source path: ${item.path}`);
    }
    const local = relative(base, path).split(sep).join('/');
    if (local.split('/').some(part => part.startsWith('.pi-suite-quarantine'))) throw new Error('Invalid nested cleanup batch');
    const valid = item.kind === 'subagents' ? /^[^/]+\.jsonl$/.test(local)
      : item.kind === 'tasks' ? /^\.pi\/tasks\/tasks-[\w-]+\.json$/.test(local)
      : base === agent && (item.kind === 'jobs' ? /^pi-suite\/jobs\/[a-f0-9]{64}\/job_[a-f0-9]{8}$/.test(local)
        : item.kind === 'workflows' ? /^pi-suite\/agents\/workflows\/[\w-]+\/wf_[a-f0-9]{12}$/.test(local)
        : item.kind === 'goals' ? /^pi-suite\/goals\/session-[\w-]+\/state\.json$/.test(local)
        : item.kind === 'schedules' && /^pi-suite\/agents\/schedules\/[\w-]+\.json$/.test(local));
    if (!valid) throw new Error(`Invalid ${item.kind} cleanup path: ${item.path}`);
    paths.add(path);
  }
  return value;
}
async function load(agentDir: string, id: string): Promise<Batch> {
  if (!batchId.test(id)) throw new Error('Invalid cleanup batch ID');
  const path = join(logDir(agentDir), `${id}.json`);
  if (!(await inspect(agentDir, path))?.isFile()) throw new Error(`Unknown cleanup batch: ${id}`);
  const batch = validate(agentDir, JSON.parse(await readFile(path, 'utf8')));
  if (batch.id !== id) throw new Error(`Mismatched cleanup batch ID: ${id}`);
  return batch;
}

async function* manifests(agentDir: string) {
  const dir = logDir(agentDir);
  if (!await inspect(agentDir, dir)) return;
  for (const entry of (await readdir(dir)).sort()) {
    const id = basename(entry, '.json');
    if (batchId.test(id) && entry.endsWith('.json')) yield await load(agentDir, id);
  }
}

export async function quarantine(agentDir: string, items: Candidate[], occupied: (owner: string) => boolean): Promise<{ids: string[]; moved: string[]; errors: string[]}> {
  if (!items.length) return {ids: [], moved: [], errors: []};
  const batch = validate(agentDir, {version: 1, id: randomUUID(), items});
  const wanted = new Map(items.map(item => [pathKey(item.path), item]));
  const reserved = new Map<Candidate, string>();
  // A retry uses the original destination for the same item, so the previous manifest
  // can still distinguish a successful retry from lost data.
  for await (const previous of manifests(agentDir)) for (const saved of previous.items) {
    const item = wanted.get(pathKey(saved.path));
    if (item && item.owner === saved.owner && item.kind === saved.kind && pathKey(item.base) === pathKey(saved.base)
      && matches(item.stamp, saved.stamp)) reserved.set(item, previous.id);
  }
  const destination = (item: Candidate) => stash(reserved.get(item) ?? batch.id, item.path);
  const groups = new Map<string, Candidate[]>();
  for (const item of items) {
    const group = groups.get(item.owner) ?? []; group.push(item); groups.set(item.owner, group);
  }
  const errors: string[] = [], eligible: Candidate[][] = [];
  for (const group of groups.values()) {
    if (occupied(group[0]!.owner)) continue;
    try {
      for (const item of group) {
        const dest = destination(item);
        if (!matches(await inspect(item.base, item.path), item.stamp) || await inspect(item.base, dest)) {
          throw new Error(`Cleanup source changed or destination is occupied: ${item.path}`);
        }
      }
      eligible.push(group);
    } catch (error) { errors.push(`${group[0]!.owner}: ${String(error)}`); }
  }
  const movable = eligible.filter(group => !occupied(group[0]!.owner));
  batch.items = movable.flat().filter(item => !reserved.has(item));
  if (batch.items.length) {
    const dir = logDir(agentDir);
    await inspect(agentDir, dir);
    await mkdir(dir, {recursive: true, mode: 0o700});
    const path = join(dir, `${batch.id}.json`), temp = join(dir, `${batch.id}.tmp`);
    const journal = await open(temp, 'wx', 0o600);
    // Publish the complete intent before moving anything. File location and identity record progress.
    try { await journal.writeFile(JSON.stringify(batch)); await journal.sync(); } finally { await journal.close(); }
    if (await inspect(agentDir, path)) throw new Error('Cleanup batch already exists');
    await rename(temp, path);
  }
  const ids = new Set<string>();
  const moved: string[] = [];
  for (const group of movable) {
    for (const item of group) {
      if (occupied(item.owner)) break;
      try {
        const dest = destination(item);
        await mkdir(dirname(dest), {recursive: true, mode: 0o700});
        const parent = await inspect(item.base, dirname(dest));
        if (!parent?.isDirectory() || parent.dev !== item.stamp.dev || await inspect(item.base, dest)
          || !matches(await inspect(item.base, item.path), item.stamp)) throw new Error('Source or destination changed');
        if (occupied(item.owner)) break;
        await rename(item.path, dest);
        moved.push(dest);
        ids.add(reserved.get(item) ?? batch.id);
      } catch (error) { errors.push(`${item.path}: ${String(error)}`); break; }
    }
  }
  return {ids: [...ids], moved, errors};
}

/** Count logical file bytes, not allocated blocks. Never read contents or follow links. */
export async function quarantinedBytes(paths: readonly string[]): Promise<number> {
  const pending = [...paths];
  let bytes = 0;
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const info = await lstat(path);
    if (info.isFile()) bytes += info.size;
    else if (info.isDirectory()) for (const name of await readdir(path)) pending.push(join(path, name));
  }
  return bytes;
}

export async function restore(agentDir: string, id: string, occupied: () => ReadonlySet<string>): Promise<{restored: number; errors: string[]}> {
  const {items} = await load(agentDir, id);
  let restored = 0;
  const errors: string[] = [];
  for (const item of items) {
    if (occupied().has(item.owner)) continue;
    const dest = stash(id, item.path);
    try {
      const source = await inspect(item.base, item.path), saved = await inspect(item.base, dest);
      if (!saved && matches(source, item.stamp)) continue; // Never moved, or already restored.
      if (source || !matches(saved, item.stamp)) throw new Error('Restore conflict or quarantined item missing/changed');
      if (occupied().has(item.owner)) continue;
      await rename(dest, item.path); restored++;
    } catch (error) { errors.push(`${item.path}: ${String(error)}`); }
  }
  return {restored, errors};
}

export async function batches(agentDir: string): Promise<string[]> {
  const result: string[] = [];
  for await (const {id, items} of manifests(agentDir)) {
    for (const item of items) {
      if (!matches(await inspect(item.base, item.path), item.stamp) || await inspect(item.base, stash(id, item.path))) {
        result.push(id); break;
      }
    }
  }
  return result.sort();
}
