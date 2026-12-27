// The one place that turns a drive's stored folder grants into the grants that
// reach one caller (Drive-style Access Plan, decisions AD12, AD24, AD25).
//
// - A person: every stored grant.
// - A session-bound credential: only the grants Kortix made or an agent holds
//   (`grantReachesSessions`, AD12). With `path_access` on, its person's own
//   folder is cut to the session's file scope (`narrowOwnFolderGrants`, AD24):
//   what the person picked, their Memory (`withOwnMemory`, AD25) and, for a
//   session of one goal, that goal's folder (`fileScopeOfSession`).
//
// - The admin rule (a project admin manages every folder): never for a session
//   that acts as its agent, with `path_access` on (`adminRuleReaches`, AD12).
//
// Every reader that builds a Files level for a caller from the stored grants
// calls `callerGrants`: the Files routes (drives/service.ts `driveSubjectFor`)
// and the Artifact routes (artifacts/service.ts `levelAt`). A session's box
// mounts through its own plan (`planSessionDrives`, the same file scope). The
// source guard `__tests__/unit-caller-grants-guard.test.ts` fails when another
// module filters grants for a session itself.

import type { Actor } from '../iam/actor';
import { configPrincipalKind, configPrincipalKindOf } from '../iam/path-access';
import { type FolderGrant, grantReachesSessions, pathWithinFolder } from './folders';
import { fileScopeOfMetadata, fileScopeOfSession } from './own-file-defaults';
import { narrowOwnFolderGrants } from './own-files';

export interface GrantCaller {
  userId: string;
  /** The session-bound credential's session (`callerKortixSessionId`); null for a person. */
  bound: string | null;
  /** The metadata of `bound`'s session, when this request read it already; absent: read here. */
  boundMetadata?: unknown;
  /** `path_access` resolves on for the drive's project. */
  pathAccess: boolean;
  /** The person's own folder (`personalFolderFor`, `ensurePersonalFolder`); null when they have none. */
  personalFolder: string | null;
  /**
   * A path in the person's own folder the cut leaves in for this one decision:
   * an artifact the session published itself (artifacts/service.ts
   * `sessionKeepsOwnArtifact`, open decision PR7f-R7-Q1). Null: none.
   */
  keep?: string | null;
}

export interface CallerGrants {
  /** The stored grants that reach the caller. */
  grants: FolderGrant[];
  /** The person's own folder when the session's file scope cuts it; null when nothing is cut. */
  cutOwn: string | null;
}

/**
 * The stored grants of one drive (`listFolderGrants`) that reach `caller`.
 * Reads the session's file scope only for a session-bound credential with
 * `path_access` on: with the flag off, or for a person, it reads nothing.
 */
export async function callerGrants(stored: readonly FolderGrant[], caller: GrantCaller): Promise<CallerGrants> {
  if (!caller.bound) return { grants: [...stored], cutOwn: null };
  const reach = stored.filter(grantReachesSessions);
  const own = caller.personalFolder;
  if (!caller.pathAccess || !own) return { grants: reach, cutOwn: null };
  const picks = 'boundMetadata' in caller ? fileScopeOfMetadata(caller.boundMetadata) : await fileScopeOfSession(caller.bound);
  if (!picks) return { grants: reach, cutOwn: null };
  const keep = caller.keep && caller.keep !== own && pathWithinFolder(caller.keep, own) ? [caller.keep.slice(own.length + 1)] : [];
  return { grants: narrowOwnFolderGrants(reach, own, caller.userId, [...picks, ...keep]), cutOwn: own };
}

/**
 * May the admin rule of Files (a project admin manages every folder but
 * people's own) count for this caller? With `path_access` on, never for a
 * session that acts as its agent: it sees the agent's view plus its person's
 * own folder (AD12), so a folder nobody shared with the agent stays closed to
 * it, whoever started it. My Kortix, and a session of a workspace with no
 * agents, act as their person (`borrowed`, AD85) and keep the person's reach.
 * Flag off: as before, everyone's own private session has it.
 */
export function adminRuleReaches(caller: { actor: Actor | null; bound: string | null; pathAccess: boolean }): boolean {
  if (!caller.pathAccess || !caller.bound || !caller.actor) return true;
  return configPrincipalKind(caller.actor.credential, null) !== 'agent';
}

/**
 * A token that acts for an agent grant with no session to scope it (a
 * personal token whose row carries an agent grant and no session id, as
 * iam/path-access.ts `configPrincipalKindOf` reads it): it is not its person
 * and no session plans its folders, so Files and its search give it nothing.
 * A session-bound credential (`bound`) answers false: its session decides.
 */
export async function agentGrantWithoutSession(actor: Actor | null, bound: string | null): Promise<boolean> {
  if (bound !== null || !actor || actor.credential.kind !== 'pat') return false;
  return (await configPrincipalKindOf(actor)) === 'borrowed';
}
