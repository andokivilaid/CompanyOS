'use client';

/**
 * Who can use this agent, as a list: one row per grant that names the agent,
 * on its People page. Both actions open the one access modal
 * (`AgentAccessDialog`), the same modal the header's Share button opens: Edit
 * opens it on that person or group.
 *
 * Gated on `project.members.manage`, the leaf the grants endpoint asserts.
 */

import type { ProjectResourceGrant } from '@kortix/sdk';
import { useProjectAccountId } from '@kortix/sdk/react';
import { PencilSimpleIcon, UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { AgentAccessDialog, grantsForAgent } from '../../access/access/access-dialog-agent';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { EntityAvatar } from '../../primitives/entity-avatar';
import { SettingsEmpty, SettingsRowGroup } from '../../primitives/settings-row';
import { SettingsListSkeleton, SkeletonBar, SkeletonButton } from '../shared/settings-list-skeleton';
import { UserAvatar } from '../../primitives/user-avatar';
import { useAgentGrants } from '../../access/access/use-agent-grants';

export function AgentAccessList({
  projectId,
  agentName,
  agentLabel,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tSharing = useI18nTranslations('accessSharing');
  const tPeople = useI18nTranslations('agentSettings.people');
  const canManage =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE).allowed === true;
  const accountId = useProjectAccountId(projectId);
  const [open, setOpen] = useState(false);
  // Stays set while the modal closes, so its fields do not change under the exit.
  const [editing, setEditing] = useState<ProjectResourceGrant | null>(null);

  const grantsQuery = useAgentGrants(projectId, canManage);
  const assigned = useMemo(() => grantsForAgent(grantsQuery.data?.grants ?? [], agentName), [grantsQuery.data, agentName]);

  if (!canManage) return null;

  const openModal = (grant: ProjectResourceGrant | null) => {
    setEditing(grant);
    setOpen(true);
  };
  const manageButton = accountId ? (
    <Button variant="secondary" aria-haspopup="dialog" onClick={() => openModal(null)}>
      {tPeople('manage')}
    </Button>
  ) : null;

  const rows = assigned.map((g) => {
    const name = g.principal_type === 'project' ? tSharing('everyone', { project: g.principal_label }) : g.principal_label;
    return (
      <li key={g.grant_id} className="flex items-center gap-3 px-4 py-3">
        {g.principal_type === 'group' ? (
          <EntityAvatar icon={UsersIcon} size="md" />
        ) : g.principal_type === 'project' ? (
          <EntityAvatar icon={UsersThreeIcon} size="md" />
        ) : (
          <UserAvatar email={g.principal_label} size="md" />
        )}
        <span className="min-w-0 flex-1">
          <span className="text-foreground block truncate text-sm font-medium">
            {name}
          </span>
          <span className="text-muted-foreground block truncate text-xs">
            {g.principal_type === 'project'
              ? tSharing('everyoneMeta')
              : g.principal_type === 'group'
                ? tSharing('groupMeta')
                : tSharing('memberMeta')}
            {g.expires_at
              ? tI18nComplete('textdc40ace03968', {
                  value0: new Date(g.expires_at).toLocaleDateString(),
                })
              : ''}
            {g.orphaned ? tI18nComplete.raw('textc795f93da2e5') : ''}
          </span>
        </span>
        <Button
          variant="ghost"
          // It opens the access dialog.
          aria-haspopup="dialog"
          aria-label={`${tI18nComplete.raw('text464c4ffd019e')} ${name}`}
          onClick={() => openModal(g)}
          disabled={!accountId}
        >
          <PencilSimpleIcon />
          {tI18nComplete.raw('text464c4ffd019e')}
        </Button>
      </li>
    );
  });

  return (
    <>
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-foreground text-sm font-medium">{tPeople('accessTitle')}</h3>
          {assigned.length > 0 || grantsQuery.isLoading ? manageButton : null}
        </div>
        {grantsQuery.isLoading ? (
          <SettingsListSkeleton rows={2} leading={<SkeletonBar className="size-8" />} line control={<SkeletonButton />} />
        ) : assigned.length === 0 ? (
          <SettingsEmpty action={manageButton}>
            <span className="mx-auto block max-w-sm text-balance">{tPeople('emptyHint', { name: agentLabel })}</span>
          </SettingsEmpty>
        ) : (
          <SettingsRowGroup>
            <ul className="divide-border/60 divide-y">{rows}</ul>
          </SettingsRowGroup>
        )}
      </section>
      {accountId ? (
        <AgentAccessDialog
          open={open}
          onOpenChange={setOpen}
          accountId={accountId}
          projectId={projectId}
          agentName={agentName}
          agentLabel={agentLabel}
          focus={editing}
        />
      ) : null}
    </>
  );
}
