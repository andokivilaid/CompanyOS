'use client';

import { useProjectAgentIdentities } from '@kortix/ui/access/access/agent-principals';
import type { PrincipalSelection } from '@kortix/ui/access/access/principal-picker';
import { useFolderPrincipals } from '@kortix/ui/files';
import type { FolderLevel } from '@kortix/sdk';

import { type NamedAccess, type SharePrincipalKind, namedKey } from './folder-audience';

/**
 * The level a new pick joins at with `path_access` on: the lowest, so a
 * share never gives more than the person chose (Drive-style Access Plan
 * A6.2). With the flag off a pick joins at Can edit, as before.
 */
export const SHARE_PICK_LEVEL: FolderLevel = 'read';

/**
 * The picks a share picker made, as named grants at `level`. The picker names
 * a person and a team by id, an agent by its service account; a share names
 * an agent by its name. `have` are the keys already listed.
 */
export function usePickedPrincipals(driveId: string, projectId: string, enabled: boolean, kinds: readonly SharePrincipalKind[]) {
  const identities = useProjectAgentIdentities(projectId, enabled && kinds.includes('agent'));
  const principals = useFolderPrincipals(driveId, enabled && (kinds.includes('member') || kinds.includes('group')));
  return (next: PrincipalSelection, level: FolderLevel, have: ReadonlySet<string>): NamedAccess[] => {
    const added: NamedAccess[] = [];
    const people = new Map(principals.data?.people.map((p) => [p.id, p.label]));
    const teams = new Map(principals.data?.teams.map((p) => [p.id, p.label]));
    for (const id of next.memberIds) added.push({ type: 'user', id, label: people.get(id) ?? id, level });
    for (const id of next.groupIds) added.push({ type: 'group', id, label: teams.get(id) ?? id, level });
    const agentNames = new Map(identities.data?.map((a) => [a.service_account_id, a.agent_name]));
    for (const saId of next.agentIds ?? []) {
      // The picker names an agent by its service account; a folder share names it by the agent's name.
      const name = agentNames.get(saId);
      if (name) added.push({ type: 'agent', id: name, label: name, level });
    }
    return added.filter((n) => !have.has(namedKey(n)));
  };
}

