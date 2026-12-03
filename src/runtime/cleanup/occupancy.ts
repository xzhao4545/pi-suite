import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { maintenanceDir, SESSION_ID } from './locations.ts';
import { inspect } from './paths.ts';
import { references, type References } from './sessions.ts';

const host = hostname();
const file = (root: string) => join(maintenanceDir(root), 'coordination.sqlite');
export async function coordinated(root: string): Promise<boolean> {
  const info = await inspect(root, file(root));
  if (info && !info.isFile()) throw new Error('Invalid cleanup coordination store.');
  return Boolean(info);
}

/** SQLite serializes publication and the final scan + move, and releases the gate on process death. */
export async function withCoordination<T>(root: string, run: (db: DatabaseSync) => Promise<T> | T, create = false): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite');
  if (!await coordinated(root) && !create) throw new Error('Cleanup coordination store is missing.');
  const db = new DatabaseSync(file(root));
  try {
    while (true) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if ((error as {errcode?: number}).errcode !== 5) throw error; // SQLITE_BUSY
        await sleep(30);
      }
    }
    if (create) {
      db.exec(`CREATE TABLE IF NOT EXISTS host (name TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS uses (token TEXT PRIMARY KEY, pid INTEGER NOT NULL,
          owner TEXT NOT NULL, paths TEXT NOT NULL, ids TEXT NOT NULL)`);
      if (!db.prepare('SELECT name FROM host').get()) db.prepare('INSERT INTO host VALUES (?)').run(host);
    }
    if (db.prepare('SELECT name FROM host').get()?.name !== host) throw new Error('Cleanup coordination requires storage local to this machine.');
    const result = await run(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export async function enableCoordination(root: string): Promise<void> {
  await coordinated(root);
  await mkdir(maintenanceDir(root), {recursive: true, mode: 0o700});
  await withCoordination(root, () => {}, true);
}

export function readOccupancy(db: DatabaseSync): {held: Set<string>; local: Set<string>; sources: {owner: string; refs: References}[]} {
  const held = new Set<string>(), local = new Set<string>(), sources: {owner: string; refs: References}[] = [];
  const forget = db.prepare('DELETE FROM uses WHERE token = ?');
  for (const row of db.prepare('SELECT * FROM uses').all()) {
    const {token, pid, owner} = row;
    const decode = (raw: unknown): string[] => {
      const values: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
      if (!Array.isArray(values) || values.some(item => typeof item !== 'string')) throw new Error('Invalid cleanup occupancy references.');
      return values;
    };
    if (typeof token !== 'string' || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0
      || typeof owner !== 'string' || !SESSION_ID.test(owner)) throw new Error('Invalid cleanup occupancy record.');
    try { process.kill(pid, 0); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') { forget.run(token); continue; }
      if (code !== 'EPERM') throw error; // An unsignalable process may still be alive.
    }
    held.add(owner);
    if (pid === process.pid) local.add(owner);
    sources.push({owner, refs: {paths: new Set(decode(row.paths)), ids: new Set(decode(row.ids))}});
  }
  return {held, local, sources};
}

export class SessionUse {
  private readonly token = randomUUID();
  private refs = references();
  private queue: Promise<void> = Promise.resolve();
  private released = false;
  private constructor(readonly root: string, readonly owner: string) {}
  static async register(root: string, owner: string, prepare: (refs: References) => Promise<void>): Promise<SessionUse> {
    const use = new SessionUse(root, owner);
    await withCoordination(root, async db => {
      await prepare(use.refs);
      db.prepare('INSERT INTO uses VALUES (?, ?, ?, ?, ?)').run(use.token, process.pid, owner,
        JSON.stringify([...use.refs.paths]), JSON.stringify([...use.refs.ids]));
    });
    return use;
  }
  async add(refs: References): Promise<void> {
    const publish = this.queue.then(async () => {
      if (this.released) throw new Error('Session occupancy ended before publishing references.');
      if (![...refs.paths].some(path => !this.refs.paths.has(path)) && ![...refs.ids].some(id => !this.refs.ids.has(id))) return;
      const next = {paths: new Set([...this.refs.paths, ...refs.paths]), ids: new Set([...this.refs.ids, ...refs.ids])};
      await withCoordination(this.root, db => {
        const updated = db.prepare('UPDATE uses SET paths = ?, ids = ? WHERE token = ?').run(JSON.stringify([...next.paths]), JSON.stringify([...next.ids]), this.token);
        if (!updated.changes) throw new Error('Cleanup occupancy was lost before publishing references.');
      });
      this.refs = next;
    });
    this.queue = publish.catch(() => {}); // Keep the queue usable; the caller receives the failure.
    return publish;
  }
  async release(): Promise<void> {
    this.released = true;
    await this.queue;
    await withCoordination(this.root, db => { db.prepare('DELETE FROM uses WHERE token = ?').run(this.token); });
  }
}

export async function assertSessionAvailable(path: string, hadConversation: boolean): Promise<void> {
  if (!hadConversation) return; // Pi intentionally defers creating new session files.
  try { if ((await stat(path)).isFile()) return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  throw new Error('This session file disappeared before Suite could open its data. Restore the main session and retry.');
}
