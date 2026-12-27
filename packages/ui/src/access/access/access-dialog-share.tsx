'use client';

// AccessDialog `share` mode: who may use ONE connector account. The shared
// audience control and nothing else: no role, and no expiry on purpose, because
// a shared account whose last grant expires silently widens to everyone.
//
// Save CREATES before it REVOKES. A shared account with no grant is usable by
// everyone in the project, so revoking group A before granting group B would
// open the account to the whole project for the gap between the two writes.

import { useTranslations } from '../../i18n';
import {
  grantConnectionAccess,
  planConnectionShare,
  planPrivateConnectionShare,
  revokeAssignment,
  shareConnection,
  type ConnectionShare,
  type ConnectionSharePlan,
  type ConnectionSharePrincipal,
} from '@kortix/sdk';
import { invalidatePermissionProbes, qk } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { errorToast, successToast } from '../../primitives/toast';
import type { AccessDialogResult } from './access-dialog';
import { AccessModal } from './access-dialog-parts';
import { AudienceFields, type AudienceValue } from './audience-fields';
import { EMPTY_PRINCIPAL_SELECTION, principalSelectionCount } from './principal-picker';
import { applyShareSelection, shareSelectionView } from './share-selection';

export { grantConnectionAccess };

/** The object a `share` dialog narrows. Connections are the one kind today. */
export interface ShareableObject {
  type: 'connection';
  id: string;
  label: string;
  /**
   * Set for the caller's OWN private account. Save then makes it a shared
   * account for the picked audience in one call (`shareConnection`), with the
   * owner kept on it unless they removed themselves.
   */
  privateOwner?: { userId: string; label: string };
}

const NONE_REMOVED: ReadonlySet<string> = new Set();

/** What the dialog opens on: the account's audience now. */
export function connectionAudience(
  object: Pick<ShareableObject, 'privateOwner'>,
  current: readonly ConnectionShare[],
): AudienceValue {
  if (object.privateOwner) {
    return { audience: 'private', picked: { memberIds: [object.privateOwner.userId], groupIds: [] } };
  }
  const { memberIds, groupIds, agentIds, everyone } = shareSelectionView(current, NONE_REMOVED, EMPTY_PRINCIPAL_SELECTION);
  return {
    // A shared account with no grant is open to everyone.
    audience: everyone || current.length === 0 ? 'project' : 'members',
    picked: { memberIds, groupIds, agentIds },
  };
}

/**
 * What Save writes for a choice, or null when there is nothing to save: the
 * audience is as it was, or "Specific" names nobody (on a shared account that
 * would open it to everyone).
 */
export function connectionAudiencePlan(
  object: Pick<ShareableObject, 'privateOwner'>,
  current: readonly ConnectionShare[],
  { audience, picked }: AudienceValue,
  projectId: string,
): { shareWith: ConnectionSharePrincipal[] } | ConnectionSharePlan | null {
  const selection = { ...EMPTY_PRINCIPAL_SELECTION, ...picked, everyone: audience === 'project' };
  const owner = object.privateOwner?.userId;
  if (owner) {
    if (audience === 'private') return null;
    const others = { ...selection, memberIds: picked.memberIds.filter((id) => id !== owner) };
    const shareWith = planPrivateConnectionShare(others, picked.memberIds.includes(owner), owner);
    return shareWith && { shareWith };
  }
  if (audience === 'project') {
    // The people and groups it is shared with keep their grants.
    if (connectionAudience(object, current).audience === 'project') return null;
    return planConnectionShare(current, new Set(), { ...EMPTY_PRINCIPAL_SELECTION, everyone: true }, projectId);
  }
  if (principalSelectionCount(selection) === 0) return null;
  const next = applyShareSelection(current, NONE_REMOVED, selection);
  const plan = planConnectionShare(current, next.removed, next.picked, projectId);
  return plan.add.length + plan.revoke.length > 0 ? plan : null;
}

export function ShareAccessBody({
  open,
  onOpenChange,
  accountId,
  projectId,
  projectName,
  object,
  current,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountId: string;
  projectId: string;
  projectName: string;
  object: ShareableObject;
  current: readonly ConnectionShare[];
  onDone?: (result: AccessDialogResult) => void;
}) {
  const t = useTranslations('accessSharing');
  const queryClient = useQueryClient();
  // Null until the person changes something: the dialog follows the server until then.
  const [edited, setEdited] = useState<AudienceValue | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setEdited(null);
  }
  const { privateOwner } = object;
  const value = edited ?? connectionAudience(object, current);
  const plan = connectionAudiencePlan(object, current, value, projectId);

  const principalLabels = useMemo(
    () => ({
      ...Object.fromEntries(current.map((grant) => [grant.principal_id, grant.label])),
      ...(privateOwner ? { [privateOwner.userId]: privateOwner.label } : {}),
    }),
    [current, privateOwner],
  );

  function invalidate() {
    void invalidatePermissionProbes(queryClient, { accountId });
    queryClient.invalidateQueries({ queryKey: ['connections', projectId] });
    queryClient.invalidateQueries({ queryKey: qk.project.scope(projectId) });
  }

  const save = useMutation({
    mutationFn: async () => {
      if (!plan) return;
      if ('shareWith' in plan) {
        // Grants and the switch to shared in one server call, so the account
        // is never open to the whole project in between.
        await shareConnection(projectId, object.id, plan.shareWith);
        return;
      }
      await grantConnectionAccess(accountId, projectId, object.id, plan.add);
      await Promise.all(plan.revoke.map((assignmentId) => revokeAssignment(accountId, assignmentId)));
    },
    onSuccess: () => {
      successToast(t('saved'));
      invalidate();
      onOpenChange(false);
      onDone?.({ failedPrincipalIds: [] });
    },
    onError: (error: Error) => {
      // A partial write already changed the audience: show what is true now.
      invalidate();
      errorToast(error.message || t('saveFailed'));
    },
  });

  return (
    <AccessModal
      open={open}
      onOpenChange={onOpenChange}
      title={t('whoCanUseName', { name: object.label })}
      onSave={() => save.mutate()}
      canSave={plan !== null}
      saving={save.isPending}
    >
      <AudienceFields
        projectId={projectId}
        labelHidden
        // A shared account has no owner to fall back to, so "Only you" is offered on a private one only.
        audiences={privateOwner ? ['private', 'project', 'members'] : ['project', 'members']}
        // `shareConnection` takes people and groups; an agent joins once the account is shared.
        kinds={privateOwner ? ['member', 'group'] : ['member', 'group', 'agent']}
        everyoneLabel={t('everyone', { project: projectName })}
        principalLabels={principalLabels}
        disabled={save.isPending}
        value={value}
        onChange={setEdited}
      />
      {privateOwner && value.audience !== 'private' ? (
        <p className="text-muted-foreground text-xs">{t('becomesShared')}</p>
      ) : null}
    </AccessModal>
  );
}
