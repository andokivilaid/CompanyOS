'use client';

/**
 * The workspace's agents on Members, in the same table as the people: one row
 * each, with its role in the role column ("Default for agents" when none is
 * set). A person and an agent answer the same question there: the most they
 * can reach (AD86: any role of the catalog but the owner). Opening a row opens
 * the agent; Change role sets its role.
 *
 * Admin-only, like roles: the reads answer 403 for anyone without
 * `policy.read`, and then no agent row shows.
 */

import type { IamRole } from '@kortix/sdk';
import {
  AgentRoleDialog,
  agentRoleLabel,
  useAgentRoles,
  type AgentRole,
  type KebabItem,
  type RoleValue,
} from '@kortix/ui/access/access/index';
import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { ArrowSquareOut, PencilSimple } from '@phosphor-icons/react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { MemberTableRow, MemberTableSkeletonRows, ROLE_TONE, type RoleTone } from './member-table';

/** The agents whose name matches the search, by name. */
export function matchingAgents(roles: readonly AgentRole[], search: string): AgentRole[] {
  const q = search.trim().toLowerCase();
  return q ? roles.filter((r) => r.agentName.toLowerCase().includes(q)) : [...roles];
}

function agentRoleTone(value: RoleValue): RoleTone {
  if (value.kind === 'none') return ROLE_TONE.none;
  if (value.kind === 'custom') return ROLE_TONE.custom;
  return value.role === 'manager' ? ROLE_TONE.manager : ROLE_TONE.member;
}

export function WorkspaceAgentRows({
  accountId,
  workspaceId,
  search,
  canManage,
  rbacEnabled,
  roles: iamRoles,
}: {
  accountId: string;
  workspaceId: string;
  search: string;
  /** `project.members.manage`: may change an agent's role. */
  canManage: boolean;
  rbacEnabled: boolean;
  /** The account's roles, to name a custom role. */
  roles?: readonly IamRole[];
}) {
  const t = useTranslations('agentRole');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const router = useRouter();
  const { roles, catalog, hidden, isLoading, setRole } = useAgentRoles(accountId, workspaceId);
  const [target, setTarget] = useState<AgentRole | null>(null);

  if (hidden) return null;
  // The agents load after the people: their rows hold the space they will take, so the table does not grow under the reader.
  if (isLoading) return <MemberTableSkeletonRows rows={2} />;
  const rows = matchingAgents(roles, search);
  const open = (name: string) => router.push(`/workspaces/${workspaceId}/settings/agents/${encodeURIComponent(name)}`);

  return (
    <>
      {rows.map((row) => {
        const kebab: KebabItem[] = [
          ...(canManage
            ? [{ label: t('changeRole'), icon: <PencilSimple className="size-3.5" />, onSelect: () => setTarget(row) }]
            : []),
          { label: t('openAgent'), icon: <ArrowSquareOut className="size-3.5" />, onSelect: () => open(row.agentName) },
        ];
        return (
          <MemberTableRow
            key={row.identity.service_account_id}
            onOpen={() => open(row.agentName)}
            openLabel={row.agentName}
            avatar={<AgentMark slug={row.agentName} />}
            name={row.agentName}
            email={t('agentKind')}
            role={agentRoleLabel(row.value, catalog ?? iamRoles, tI18nComplete) ?? t('defaultRole')}
            roleTone={agentRoleTone(row.value)}
            kebab={kebab}
            kebabLabel={tI18nComplete('text33da220b1a34', { value0: row.agentName })}
          />
        );
      })}
      <AgentRoleDialog
        accountId={accountId}
        target={target}
        onOpenChange={(next) => {
          if (!next) setTarget(null);
        }}
        onSave={(agentName, next) => setRole.mutateAsync({ agentName, next })}
        saving={setRole.isPending}
        rbacEnabled={rbacEnabled}
      />
    </>
  );
}
