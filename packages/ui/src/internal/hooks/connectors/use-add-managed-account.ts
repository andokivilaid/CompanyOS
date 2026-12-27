'use client';

import { useConnectMemberAccount } from './use-connect-member-account';
import { useConnectProjectAccount } from './use-connect-project-account';
import { grantConnectionAccess } from '../../../access/access/access-dialog-share';
import {
  newAccountGrantees,
  type NewAccountDraft,
} from '../../../customize/sections/view/connector-connections';

/**
 * Add a NEW named account to a managed (Composio) connector, for the
 * audience the Add account form chose, and resolve with its connection id.
 *
 * Only you creates the caller's own account. Everyone and specific people
 * create a shared one; for specific people the grants are written after the
 * row exists and before the provider window opens, so the account never holds
 * a credential while it is open to the whole project. Errors toast in the
 * underlying hooks and reject here.
 */
export function useAddManagedAccount(
  projectId: string,
  slug: string,
  accountId: string | null | undefined,
  onConnected: () => void,
) {
  const addMine = useConnectMemberAccount(projectId, slug, onConnected);
  const addProject = useConnectProjectAccount(projectId, slug, onConnected);
  return {
    isPending: addMine.isPending || addProject.isPending,
    add: async (draft: NewAccountDraft): Promise<{ connectionId: string | null }> => {
      const label = draft.label.trim();
      if (draft.audience === 'private') return addMine.mutateAsync({ label });
      return addProject.mutateAsync({
        label,
        beforeAuthorize:
          draft.audience === 'members'
            ? (connectionId) =>
                grantConnectionAccess(
                  accountId ?? '',
                  projectId,
                  connectionId,
                  newAccountGrantees(draft.picked),
                )
            : undefined,
      });
    },
  };
}
