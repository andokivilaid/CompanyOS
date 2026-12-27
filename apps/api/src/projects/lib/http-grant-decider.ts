/**
 * Who may decide an access request, for one HTTP request: the person holds
 * the right the granting route checks (`grantDecisionCheck`). A session never
 * decides. The Needs you list, GET /grant-requests and both decide routes use
 * this one rule.
 */
import type { Context } from 'hono';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { projectCapabilityAllowed, readableSession } from './access';
import { folderGrantable, grantDecisionCheck, type GrantRequestRow } from './grant-requests';

/**
 * Whether the person calling may decide `row`: they hold the right the
 * granting route checks (`grantDecisionCheck`). A session never decides.
 * Memoized per action and per session for a list.
 */
export function grantDeciderOf(c: Context, loaded: Parameters<typeof readableSession>[0], projectId: string) {
  const memo = new Map<string, Promise<boolean>>();
  const once = (key: string, read: () => Promise<boolean>) => {
    let hit = memo.get(key);
    if (!hit) {
      hit = read().catch(() => false);
      memo.set(key, hit);
    }
    return hit;
  };
  // One folder is asked once a request, however many requests name it. A failed ask is not kept: it throws, as before.
  const folders = new Map<string, Promise<boolean>>();
  const mayFolder = (driveId: string, path: string) => {
    const key = `${driveId}:${path}`;
    const asked = folders.get(key) ?? folderGrantable(driveId, path, credentialHeadersOf(c));
    folders.set(key, asked);
    asked.catch(() => folders.delete(key));
    return asked;
  };
  const may = (action: string) => once(action, () => projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, action));
  return async (row: Pick<GrantRequestRow, 'requesterType' | 'resourceType' | 'resourceId'>): Promise<boolean> => {
    if (isProjectSessionPrincipal(c)) return false;
    const check = grantDecisionCheck(row);
    if (check.kind === 'folder') return mayFolder(check.driveId, check.path);
    if (check.kind === 'session') {
      // The sharing route's own test: the owner, or a manager of a session no person owns.
      return once(`session:${check.sessionId}`, async () =>
        (await readableSession(loaded, check.sessionId, callerKortixSessionId(c)))?.canManageSharing === true);
    }
    for (const action of check.actions) if (!(await may(action))) return false;
    return true;
  };
}

/** The decider's own credential, for the granting route run in this process. */
export function credentialHeadersOf(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'cookie', 'x-api-key']) {
    const value = c.req.header(name);
    if (value) headers[name] = value;
  }
  return headers;
}
