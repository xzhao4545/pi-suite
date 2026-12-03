import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

type SessionManager = ExtensionContext['sessionManager'];

const branches = new WeakMap<SessionManager, { sessionId: string; leaf: string | null; ids: ReadonlySet<string> }>();

/** Pi rebuilds a branch on every getBranch() call. Share membership across consumers of the same leaf. */
export function branchIds(session: SessionManager): ReadonlySet<string> {
  const leaf = session.getLeafId(), sessionId = session.getSessionId(), cached = branches.get(session);
  if (cached?.leaf === leaf && cached.sessionId === sessionId) return cached.ids;
  const ids = new Set(session.getBranch().map(entry => entry.id));
  branches.set(session, { sessionId, leaf, ids });
  return ids;
}
