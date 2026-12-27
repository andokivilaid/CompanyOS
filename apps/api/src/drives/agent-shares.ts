// The Files shares of an agent follow its name, with `path_access` on
// (Drive-style Access Plan A8.3, the Files half of trap T16). An agent holds a
// shared folder through its service account, which is kept for its name: without
// this, a new agent that takes the name of a deleted one would open its folders.
//
// Run after a saved config change by `keepConfigGrantsInLine`
// (projects/config-source/config-grant-upkeep.ts), which does the same for the
// config grants. Only shares someone made: a folder Kortix gives an agent
// (`system`) is computed from the agent itself.

import { logger } from '../lib/logger';
import { USERS_DIR } from './folders';
import { enforceProjectMounts, findProjectDrive, listFolderGrants, removeFolderGrant, setFolderGrant } from './service';

export interface AgentNameChange {
  projectId: string;
  /** Service accounts whose shares go: a deleted agent's, and the one a new agent's name still has. */
  cleared: readonly string[];
  /**
   * A renamed agent. The shares of the new name's service account go first.
   * `moves`: the old name's shares go to the new one (the writer is an owner
   * or admin, or Kortix itself, AD18), but never one inside a person's own
   * folder, which no admin shares. The others end.
   */
  renamed: { from: string | null; to: string; moves: boolean } | null;
}

/** Keep the Files shares of agents in line with a config change that deleted, created or renamed one. */
export async function followAgentNames(change: AgentNameChange): Promise<void> {
  const { renamed } = change;
  const ends = new Set(change.cleared);
  if (renamed && renamed.from !== renamed.to) {
    ends.add(renamed.to);
    if (renamed.from) ends.add(renamed.from);
  }
  if (ends.size === 0) return;
  const drive = await findProjectDrive(change.projectId);
  if (!drive) return;
  const shares = (await listFolderGrants(drive)).filter((g) => g.principalType === 'agent' && g.source !== 'system' && ends.has(g.principalId));
  if (shares.length === 0) return;
  for (const g of shares) await removeFolderGrant(drive, g.grantId!);
  if (renamed?.from && renamed.from !== renamed.to && renamed.moves) {
    for (const g of shares) {
      if (g.principalId !== renamed.from || g.path.startsWith(`${USERS_DIR}/`)) continue;
      await setFolderGrant({ drive, path: g.path, principal: { type: 'agent', id: renamed.to }, level: g.level, grantedBy: null });
    }
  }
  const pending = await enforceProjectMounts(drive);
  if (pending) logger.warn(`[drives] ${pending} running sessions of project ${change.projectId} do not yet follow the Files shares of a deleted or renamed agent; the drive worker retries`);
}
