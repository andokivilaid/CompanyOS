'use client';

import { ApiError, type ProjectSessionGroup } from '@kortix/sdk';
import { useSetWorkspaceSessionGroupSharing } from '@kortix/sdk/react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { AudienceFields, type AudienceValue } from '../../access/access/audience-fields';
import { SHARE_GROUP, ShareLinkField, ShareRole, ShareRow, type ShareCandidate } from '../../access/share-dialog';
import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { useUiViewerId } from '../../providers/ui-provider';
import { spacePeople, useSpaceAudienceLabel, type WorkspacePerson } from './space-people';

const subscribeNoop = () => () => {};
const getBrowserOrigin = () => window.location.origin;
const getServerOrigin = () => '';

/** Who can open the space now. A private space with nobody added is its creator's alone. */
export function spaceSharingAudience(space: ProjectSessionGroup): AudienceValue {
  const memberIds = [...(space.member_ids ?? [])];
  return {
    audience: space.visibility === 'project' ? 'project' : memberIds.length > 0 ? 'members' : 'private',
    picked: { memberIds, groupIds: [] },
  };
}

/** The write for a choice, or null when nothing changed or "Specific people" names nobody. */
export function spaceSharingInput(space: ProjectSessionGroup, { audience, picked }: AudienceValue) {
  const now = spaceSharingAudience(space);
  if (audience === 'project') return now.audience === 'project' ? null : { visibility: 'project' as const };
  if (audience === 'private') return now.audience === 'private' ? null : { visibility: 'private' as const, member_ids: [] };
  if (picked.memberIds.length === 0) return null;
  const same = now.audience === 'members' && [...now.picked.memberIds].sort().join() === [...picked.memberIds].sort().join();
  return same ? null : { visibility: 'private' as const, member_ids: picked.memberIds };
}

function candidateOf(id: string, person: WorkspacePerson | undefined): ShareCandidate {
  return {
    id,
    kind: 'member',
    label: person?.name ?? person?.email ?? id,
    sublabel: person?.name ? person.email : null,
    email: person?.email ?? null,
    avatarUrl: person?.avatarUrl ?? null,
  };
}

/**
 * Who can open a space, in the Members pane of Space settings: only its
 * creator, everyone in the workspace, or specific people, then its link.
 * Whoever may not manage the space reads who has access.
 */
export function SpaceSharePanel({
  projectId,
  space,
  onDraftChange,
}: {
  projectId: string;
  space: ProjectSessionGroup;
  /** Whether the pane holds an unsaved choice, so closing the dialog can ask first. */
  onDraftChange?: (hasDraft: boolean) => void;
}) {
  const t = useTranslations('sessionSpaces');
  const tSharing = useTranslations('accessSharing');
  const share = useSetWorkspaceSessionGroupSharing(projectId);
  const viewerId = useUiViewerId();
  const people = spacePeople(space);
  const audienceLabel = useSpaceAudienceLabel(space);
  const creator = space.created_by;
  const creatorPerson = creator ? people.get(creator) : undefined;
  const creatorName = creatorPerson?.name || creatorPerson?.email;
  const canManage = space.can_manage === true;

  // Null until the person changes something: the pane follows the server until then.
  const [edited, setEdited] = useState<AudienceValue | null>(null);
  const value = edited ?? spaceSharingAudience(space);
  const input = spaceSharingInput(space, value);
  const hasDraft = input !== null;
  useEffect(() => {
    onDraftChange?.(hasDraft);
  }, [hasDraft, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);

  const save = async () => {
    if (!input) return;
    try {
      await share.mutateAsync({ groupId: space.group_id, input });
      successToast(t('shared'));
      setEdited(null);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      errorToast(code === 'not_a_member' ? t('shareNotMember') : t('shareFailed'));
    }
  };

  const excludeUserIds = useMemo(() => (creator ? [creator] : undefined), [creator]);
  const origin = useSyncExternalStore(subscribeNoop, getBrowserOrigin, getServerOrigin);
  const href = uiRoutes().sessionSpace?.(projectId, space.group_id);
  const link = href && origin ? `${origin}${href}` : null;
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      successToast(t('linkCopied'));
    } catch {
      errorToast(t('linkCopyFailed'));
    }
  };

  return (
    <div className="space-y-5">
      {canManage ? (
        <>
          <AudienceFields
            projectId={projectId}
            label={tSharing('whoCanOpen')}
            kinds={['member']}
            everyoneLabel={tSharing('visibilityEveryone')}
            copy={{
              private: {
                // Whoever manages a space they did not create does not keep it themselves.
                label: creator && creator !== viewerId && creatorName ? tSharing('onlyRequester', { name: creatorName }) : undefined,
                description: tSharing('onlyYouOpenDescription'),
              },
            }}
            excludeUserIds={excludeUserIds}
            principalLabels={Object.fromEntries([...people].map(([id, person]) => [id, person.name || person.email || id]))}
            disabled={share.isPending}
            value={value}
            onChange={setEdited}
          />
          {hasDraft ? (
            <div className="flex justify-end">
              <Button type="button" disabled={share.isPending} aria-busy={share.isPending} onClick={() => void save()}>
                {share.isPending ? <Loading /> : null}
                {tSharing('save')}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <section className="space-y-2">
          <h3 className="text-foreground text-sm font-medium">{audienceLabel}</h3>
          <ul className={SHARE_GROUP}>
            {creator ? <ShareRow candidate={candidateOf(creator, creatorPerson)} trailing={<ShareRole>{t('shareOwner')}</ShareRole>} /> : null}
            {space.visibility === 'project'
              ? null
              : (space.member_ids ?? []).map((id) => (
                  <ShareRow key={id} candidate={candidateOf(id, people.get(id))} trailing={<ShareRole>{t('roleMember')}</ShareRole>} />
                ))}
          </ul>
        </section>
      )}
      {link ? <ShareLinkField link={link} copyLabel={t('copyLink')} onCopy={() => void copy()} /> : null}
    </div>
  );
}
