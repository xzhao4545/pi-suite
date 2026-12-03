import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { errnoCode } from '../../jobs/types.ts';

export type FileStamp = Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'birthtimeMs'>;
export const stamp = ({dev, ino, size, mtimeMs, birthtimeMs}: Stats): FileStamp => ({dev, ino, size, mtimeMs, birthtimeMs});
export const matches = (info: FileStamp | undefined, expected: FileStamp): boolean => !!info && sameRoot(info, expected)
  && info.size === expected.size && info.mtimeMs === expected.mtimeMs;
export const sameRoot = (info: Pick<Stats, 'dev' | 'ino' | 'birthtimeMs'>, expected: typeof info): boolean =>
  info.dev === expected.dev && info.ino === expected.ino && info.birthtimeMs === expected.birthtimeMs;
export const pathKey = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
export function contains(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
export async function statIfPresent(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); } catch (error) { if (errnoCode(error) !== 'ENOENT') throw error; }
}
/** References can use Pi's workspace aliases even when moves use only canonical paths. */
export async function referenceKey(path: string): Promise<string> {
  try { return pathKey(await realpath(path)); }
  catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
    try { return pathKey(join(await realpath(dirname(path)), basename(path))); }
    catch (parentError) { if (errnoCode(parentError) !== 'ENOENT') throw parentError; return pathKey(path); }
  }
}

/** Managed roots are canonical; never traverse a redirected component during a move. */
export async function inspect(base: string, path: string): Promise<Stats | undefined> {
  if (!contains(base, path)) throw new Error(`Path leaves managed root: ${path}`);
  let current = base;
  let info = await lstat(base);
  if (!info.isDirectory() || pathKey(await realpath(base)) !== pathKey(base)) throw new Error(`Invalid managed root: ${base}`);
  for (const part of relative(base, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    const child = await statIfPresent(current);
    if (!child) return;
    if (child.isSymbolicLink()) throw new Error(`Managed path is a link: ${current}`);
    info = child;
  }
  return info;
}
