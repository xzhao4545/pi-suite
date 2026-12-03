import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { JsonStore } from '../json-store.ts';
import { inspect, pathKey, sameRoot } from './paths.ts';

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const directory = Type.Object({path: Type.String(), dev: Type.Number(), ino: Type.Number(), birthtimeMs: Type.Number()});
const location = Type.Object({id: Type.String({pattern: SESSION_ID.source}), file: Type.String(),
  root: directory, workspace: directory});
const schema = Type.Object({version: Type.Literal(1), sessions: Type.Array(location), childRoots: Type.Array(directory)});
type Registry = Static<typeof schema>;
export type Home = Static<typeof location>;
export type Directory = Static<typeof directory>;
export const maintenanceDir = (agentDir: string) => join(agentDir, 'pi-suite', 'cleanup');

class LocationStore extends JsonStore<Registry> {
  constructor(agentDir: string) {
    const empty = (): Registry => ({version: 1, sessions: [], childRoots: []});
    super(join(maintenanceDir(agentDir), 'locations.json'), empty(), value => {
      if (!Value.Check(schema, value) || value.sessions.some(home => !isAbsolute(home.file) || !home.file.endsWith('.jsonl')
        || pathKey(dirname(home.file)) !== pathKey(home.root.path)) ||
        [...value.childRoots, ...value.sessions.flatMap(home => [home.root, home.workspace])].some(dir => !isAbsolute(dir.path))) {
        throw new Error('Invalid session location registry');
      }
      return value;
    }, 'CLEANUP_LOCATIONS', {missing: empty, skipUnchanged: true});
  }
  remember(home: Home) {
    return this.mutate(data => {
      if (!data.sessions.some(other => other.id === home.id && pathKey(home.file) === pathKey(other.file)
        && sameRoot(home.root, other.root) && sameRoot(home.workspace, other.workspace))) data.sessions.push(home);
    });
  }
  addChild(root: Directory) {
    return this.mutate(data => {
      if (!data.childRoots.some(other => pathKey(other.path) === pathKey(root.path) && sameRoot(root, other))) data.childRoots.push(root);
    });
  }
}
const stores = new Map<string, LocationStore>();
function store(agentDir: string): LocationStore {
  const key = pathKey(agentDir);
  let current = stores.get(key);
  if (!current) { current = new LocationStore(agentDir); stores.set(key, current); }
  return current;
}
export async function locations(agentDir: string): Promise<Registry> {
  await inspect(agentDir, join(maintenanceDir(agentDir), 'locations.json'));
  return store(agentDir).snapshot();
}

export async function identifyDirectory(path: string): Promise<Directory> {
  const canonical = await realpath(path), info = await inspect(canonical, canonical);
  return {path: canonical, dev: info!.dev, ino: info!.ino, birthtimeMs: info!.birthtimeMs};
}
export async function verifyDirectory(dir: Directory): Promise<void> {
  const info = await inspect(dir.path, dir.path);
  if (!info || !sameRoot(info, dir)) throw new Error(`Storage directory changed or is unavailable: ${dir.path}`);
}

export async function rememberVerifiedHome(agentDir: string, home: Home): Promise<void> {
  await inspect(agentDir, join(maintenanceDir(agentDir), 'locations.json'));
  await store(agentDir).remember(home);
}

/** Nothing in the registry claims a session that only exists in memory. */
export async function rememberSession(agentDir: string, session: ExtensionContext['sessionManager']): Promise<boolean> {
  const file = session.getSessionFile(), header = session.getHeader();
  if (!file || !header || !SESSION_ID.test(header.id)) return false;
  const root = await identifyDirectory(dirname(file)), canonical = join(root.path, basename(file));
  const info = await inspect(root.path, canonical);
  if (!info) return false; // Pi writes new sessions only once they have a conversation.
  if (!info.isFile()) throw new Error(`Session path is not a regular file: ${canonical}`);
  const workspace = await identifyDirectory(header.cwd), base = await realpath(agentDir);
  await rememberVerifiedHome(base, {id: header.id, file: canonical, root, workspace});
  return true;
}

const childSeen = new Set<string>();
export async function rememberChildRoot(agentDir: string, directory: string): Promise<void> {
  const root = await identifyDirectory(directory);
  const key = JSON.stringify([agentDir, root.path, root.dev, root.ino, root.birthtimeMs]);
  if (!childSeen.has(key)) {
    const base = await realpath(agentDir);
    await inspect(base, join(maintenanceDir(base), 'locations.json'));
    await store(base).addChild(root); childSeen.add(key);
  }
}
