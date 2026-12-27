'use client';

/**
 * Who can use one agent: the access modal an agent's Share button and its
 * People page open. Everyone in the workspace, or specific people and groups;
 * the role and the expiry of what is being added or edited sit under the
 * picker. "Only you" is not offered: the API has no such state for an agent.
 *
 * The rows it reads and writes are the grants that name this agent
 * (`agent-user` on the agent). "Everyone" is the real grant to the workspace.
 * With no grant at all only workspace managers can use the agent; My Kortix
 * is open to every member then (`openToEveryMember`, `apps/api/src/iam/authorize.ts`).
 */

import {
  deleteProjectResourceGrant,
  inviteProjectMember,
  listProjectAccess,
  type ProjectAccessResponse,
  type ProjectResourceGrant,
  type ProjectRole,
} from '@kortix/sdk';
import { contract, invalidatePermissionProbes, qk, useProjectName } from '@kortix/sdk/react';
import { isMyKortixAgentName } from '@kortix/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useAgentGrants } from './use-agent-grants';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Field, FieldLabel } from '../../primitives/field';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, successToast, warningToast } from '../../primitives/toast';
import { AccessModal, ExpiryPicker } from './access-dialog-parts';
import { endOfLocalDayIso, isoToDateInputValue } from './access-shared';
import {
  assignAgent,
  changeProjectRole,
  grantInProject,
  unassignAgent,
  undeliveredInviteUrl,
  type GranteeType,
} from './access-writers';
import { AgentInheritsPreview } from './agent-inherits-preview';
import { AudienceFields, type AudienceValue } from './audience-fields';
import {
  ROLE_NONE,
  RoleSelect,
  baselineBuiltinRole,
  builtinRole,
  customRole,
  roleValuesEqual,
  type RoleValue,
} from './role-select';

/** The grants that name `agentName`. Orphaned rows (agent renamed) are kept —
 *  they are inert, and hiding them would hide the thing to clean up. */
export function grantsForAgent(grants: readonly ProjectResourceGrant[], agentName: string): ProjectResourceGrant[] {
  return grants.filter((g) => g.resource_type === 'agent' && g.resource_id === agentName);
}

/** What the dialog opens on: the agent's audience now. */
export function agentAudience(grants: readonly ProjectResourceGrant[]): AudienceValue {
  const ids = (type: ProjectResourceGrant['principal_type']) =>
    grants.filter((g) => g.principal_type === type).map((g) => g.principal_id);
  return {
    audience: grants.some((g) => g.principal_type === 'project') ? 'project' : 'members',
    picked: { memberIds: ids('member'), groupIds: ids('group'), inviteEmails: [] },
  };
}

/** The workspace role a person or a group holds now, for the edit fields. A custom role brings its own expiry. */
function currentRole(
  access: ProjectAccessResponse | undefined,
  grant: ProjectResourceGrant,
): { role: RoleValue; expiresAt: string | null } {
  const member = access?.members.find((m) => m.user_id === grant.principal_id);
  const group = access?.group_access?.find((g) => g.group_id === grant.principal_id);
  const policy =
    grant.principal_type === 'member'
      ? member?.custom_role_policies?.find((p) => p.scope_type !== 'account' && p.source !== 'group')
      : group?.custom_role_policies.find((p) => p.scope_type !== 'account');
  if (policy) return { role: customRole(policy.role_id), expiresAt: policy.expires_at };
  const role = grant.principal_type === 'member' ? member?.project_role : group?.built_in_role;
  return { role: role === 'manager' || role === 'member' ? builtinRole(role) : ROLE_NONE, expiresAt: null };
}

/** The person or group is in the workspace already: giving them the agent leaves their role as it is. Pure. */
export function inWorkspace(access: ProjectAccessResponse | undefined, grantee: { type: GranteeType; id: string }): boolean {
  if (grantee.type === 'group') {
    const group = access?.group_access?.find((g) => g.group_id === grantee.id);
    return !!group && (!!group.built_in_role || group.custom_role_policies.length > 0);
  }
  const member = access?.members.find((m) => m.user_id === grantee.id);
  return !!member && (member.has_implicit_access || !!member.effective_project_role || !!member.project_role || !!member.custom_role_policies?.length);
}

export interface AgentAccessPlan {
  /** Grant everyone in the workspace the agent, or set that grant's new expiry. */
  everyone: boolean;
  /** People and groups picked that hold no grant on the agent yet. */
  add: Array<{ type: GranteeType; id: string }>;
  invite: string[];
  /** The edited grant changed its role or its expiry. */
  edit: boolean;
  revoke: ProjectResourceGrant[];
}

/** What Save writes for a choice. Choosing everyone keeps the grants people and groups have. */
export function agentAccessPlan(
  grants: readonly ProjectResourceGrant[],
  { audience, picked }: AudienceValue,
  changed: { role: boolean; expires: boolean },
  focus: ProjectResourceGrant | null,
): AgentAccessPlan {
  const everyoneNow = grants.some((g) => g.principal_type === 'project');
  if (audience === 'project') {
    // Editing one person while everyone has the agent: the changes are theirs, not everyone's.
    return {
      everyone: !everyoneNow || (!focus && changed.expires),
      add: [],
      invite: [],
      edit: everyoneNow && !!focus && (changed.role || changed.expires),
      revoke: [],
    };
  }
  const held = (type: GranteeType, id: string) => grants.some((g) => g.principal_type === type && g.principal_id === id);
  const kept = (g: ProjectResourceGrant) =>
    g.principal_type === 'member'
      ? picked.memberIds.includes(g.principal_id)
      : g.principal_type === 'group' && picked.groupIds.includes(g.principal_id);
  return {
    everyone: false,
    add: [
      ...picked.memberIds.filter((id) => !held('member', id)).map((id) => ({ type: 'member' as const, id })),
      ...picked.groupIds.filter((id) => !held('group', id)).map((id) => ({ type: 'group' as const, id })),
    ],
    invite: picked.inviteEmails ?? [],
    edit: !!focus && kept(focus) && (changed.role || changed.expires),
    revoke: grants.filter((g) => !kept(g)),
  };
}

export function agentPlanIsEmpty(plan: AgentAccessPlan): boolean {
  return !plan.everyone && !plan.edit && plan.add.length + plan.invite.length + plan.revoke.length === 0;
}

interface Draft {
  value: AudienceValue | null;
  /** Null: as it is now. */
  role: RoleValue | null;
  expires: string | null;
}
const UNTOUCHED: Draft = { value: null, role: null, expires: null };

export function AgentAccessDialog({
  open,
  onOpenChange,
  accountId,
  projectId,
  agentName,
  agentLabel,
  focus: focusProp = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountId: string;
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The grant being edited: Role and Expires open on this person or group. */
  focus?: ProjectResourceGrant | null;
}) {
  const t = useTranslations('accessSharing');
  const tCommon = useTranslations('common');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();
  const projectName = useProjectName(projectId) ?? t('thisWorkspace');

  const grantsQuery = useAgentGrants(projectId, open);
  const accessQuery = useQuery({
    queryKey: qk.project.access(projectId),
    queryFn: () => listProjectAccess(projectId),
    enabled: open,
    ...contract('inventory'),
  });
  const grants = useMemo(() => grantsForAgent(grantsQuery.data?.grants ?? [], agentName), [grantsQuery.data, agentName]);

  const [draft, setDraft] = useState<Draft>(UNTOUCHED);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setDraft(UNTOUCHED);
  }

  const value = draft.value ?? agentAudience(grants);
  const everyone = value.audience === 'project';
  const focus = focusProp && focusProp.principal_type !== 'project' ? focusProp : null;
  const focusIds = focus?.principal_type === 'group' ? value.picked.groupIds : value.picked.memberIds;
  // Unticked, or everyone newly picked: there is nothing left to edit about them.
  const stillHeld = everyone ? agentAudience(grants).audience === 'project' : focusIds.includes(focus?.principal_id ?? '');
  const editing = focus && stillHeld ? focus : null;
  const current = editing ? currentRole(accessQuery.data, editing) : null;
  const held = current?.role ?? null;

  const expiryOf = (editing ?? (everyone ? grants.find((g) => g.principal_type === 'project') : null))?.expires_at;
  const expiresNow = isoToDateInputValue(expiryOf);
  const expires = draft.expires ?? expiresNow;
  const roleNow = held ?? builtinRole('member');
  const role = draft.role ?? roleNow;
  const changed = { role: !!held && !roleValuesEqual(roleNow, role), expires: expires !== expiresNow };
  const plan = agentAccessPlan(grants, value, changed, editing);
  const adding = plan.add.length + plan.invite.length > 0;
  /** Only who is new to the workspace gets a role here. */
  const joining = plan.invite.length > 0 || plan.add.some((grantee) => !inWorkspace(accessQuery.data, grantee));
  const keepsRole = plan.add.some((grantee) => inWorkspace(accessQuery.data, grantee));

  const save = useMutation({
    mutationFn: async () => {
      const expiresIso = endOfLocalDayIso(expires);
      const access = {
        builtin: (baselineBuiltinRole('project', role) ?? 'member') as ProjectRole,
        roleId: role.kind === 'custom' ? role.roleId : null,
        expiresIso,
      };
      const writes: Array<() => Promise<unknown>> = [];
      if (plan.everyone) writes.push(() => assignAgent(accountId, 'project', projectId, projectId, agentName, expiresIso));
      for (const grantee of plan.add) {
        writes.push(() =>
          inWorkspace(accessQuery.data, grantee)
            ? assignAgent(accountId, grantee.type, grantee.id, projectId, agentName, expiresIso)
            : grantInProject(accountId, projectId, grantee, { ...access, agentIds: [agentName] }),
        );
      }
      if (plan.edit && editing && held) {
        const grantee = { type: editing.principal_type as GranteeType, id: editing.principal_id };
        writes.push(async () => {
          // Expires is the agent's: the workspace role keeps the expiry it has.
          if (changed.role && role.kind !== 'none') {
            await changeProjectRole(accountId, projectId, grantee, {
              ...access,
              expiresIso: current?.expiresAt ?? undefined,
              current: held,
              roleChanged: true,
              expiryChanged: false,
            });
          }
          if (changed.expires) await assignAgent(accountId, grantee.type, grantee.id, projectId, agentName, expiresIso);
        });
      }
      const settled = await Promise.allSettled(writes.map((write) => write()));
      const invited = await Promise.allSettled(
        plan.invite.map((email) => inviteProjectMember(projectId, email, access.builtin, expiresIso ?? null)),
      );
      // Take access away last, and only when everything given landed: a failed
      // add must not leave the agent with nobody.
      const given = [...settled, ...invited].every((result) => result.status === 'fulfilled');
      const removed = given
        ? await Promise.allSettled(
            plan.revoke.map((grant) =>
              grant.principal_type === 'project'
                ? deleteProjectResourceGrant(projectId, grant.grant_id)
                : unassignAgent(accountId, grant.principal_type, grant.principal_id, projectId, agentName),
            ),
          )
        : [];
      const failure = [...settled, ...invited, ...removed].find((result) => result.status === 'rejected');
      return {
        failure,
        inviteUrl: undeliveredInviteUrl(invited),
        // An invite that went out is not sent again by a second Save.
        unsentInvites: plan.invite.filter((_, index) => invited[index]?.status === 'rejected'),
      };
    },
    onSuccess: ({ failure, inviteUrl, unsentInvites }) => {
      void invalidatePermissionProbes(queryClient, { accountId });
      queryClient.invalidateQueries({ queryKey: ['account-members', accountId] });
      queryClient.invalidateQueries({ queryKey: ['account-groups', accountId] });
      queryClient.invalidateQueries({ queryKey: ['account-invites', accountId] });
      queryClient.invalidateQueries({ queryKey: ['iam-assignments', accountId] });
      queryClient.invalidateQueries({ queryKey: ['account-resource-grants', accountId, 'agent'] });
      queryClient.invalidateQueries({ queryKey: qk.project.scope(projectId) });
      if (inviteUrl !== undefined) {
        warningToast(tI18nComplete.raw('textc32c6c7ee51b'), {
          duration: 10_000,
          actions: [
            { label: tI18nComplete.raw('text6aaa89b8157c'), onClick: () => void navigator.clipboard.writeText(inviteUrl) },
          ],
        });
      }
      if (failure) {
        const { reason } = failure as PromiseRejectedResult;
        errorToast(reason instanceof Error && reason.message ? reason.message : t('saveFailed'));
        setDraft((d) =>
          d.value ? { ...d, value: { ...d.value, picked: { ...d.value.picked, inviteEmails: unsentInvites } } } : d,
        );
        return;
      }
      if (inviteUrl === undefined) successToast(t('saved'));
      onOpenChange(false);
    },
    onError: (error: Error) => errorToast(error.message || t('saveFailed')),
  });

  const pending = save.isPending;
  const failed = grantsQuery.isError || accessQuery.isError;
  const ready = !!grantsQuery.data && !!accessQuery.data;
  const declares = grantsQuery.data?.resources.agents.find((agent) => agent.id === agentName)?.declares;
  const nobody = !everyone && value.picked.memberIds.length + value.picked.groupIds.length === 0;

  return (
    <AccessModal
      open={open}
      onOpenChange={onOpenChange}
      title={t('whoCanUseName', { name: agentLabel })}
      onSave={() => save.mutate()}
      canSave={ready && !agentPlanIsEmpty(plan)}
      saving={pending}
    >
      {ready ? (
        <>
          <AudienceFields
            projectId={projectId}
            labelHidden
            audiences={['project', 'members']}
            kinds={['member', 'group']}
            allowInvite
            everyoneLabel={t('everyone', { project: projectName })}
            copy={{ members: { description: t('agentSpecificDescription') } }}
            principalLabels={Object.fromEntries(grants.map((grant) => [grant.principal_id, grant.principal_label]))}
            disabled={pending}
            value={value}
            // Role and expiry belong to the answer they were set under.
            onChange={(next) => setDraft((d) => (next.audience === value.audience ? { ...d, value: next } : { ...UNTOUCHED, value: next }))}
          />
          {nobody ? (
            <p className="text-muted-foreground text-xs" role="status">
              {t(isMyKortixAgentName(agentName) ? 'agentNobodyOpen' : 'agentNobody')}
            </p>
          ) : null}
          {plan.invite.length > 0 ? <p className="text-muted-foreground text-xs">{t('agentInviteNote')}</p> : null}
          {joining || editing ? (
            <Field className="gap-1.5">
              <FieldLabel htmlFor="agent-access-role">{tI18nComplete.raw('text14736a2eb9f4')}</FieldLabel>
              <RoleSelect
                id="agent-access-role"
                size="lg"
                scope="project"
                accountId={accountId}
                value={role}
                onChange={(next) => setDraft((d) => ({ ...d, role: next }))}
                disabled={pending}
              />
            </Field>
          ) : null}
          {everyone || adding || editing ? (
            <Field className="gap-1.5">
              <FieldLabel htmlFor="agent-access-expires">{tI18nComplete.raw('textf6725f3af08a')}</FieldLabel>
              <ExpiryPicker
                id="agent-access-expires"
                value={expires}
                onChange={(next) => setDraft((d) => ({ ...d, expires: next }))}
                disabled={pending}
              />
            </Field>
          ) : null}
          {editing || joining || keepsRole ? (
            <p className="text-muted-foreground text-xs">
              {editing
                ? t(joining ? 'roleForNameAndAdded' : 'roleForName', { name: editing.principal_label })
                : joining
                  ? t('roleForAdded')
                  : null}{' '}
              {keepsRole ? t('roleKept') : null}
            </p>
          ) : null}
          {declares ? <AgentInheritsPreview projectId={projectId} declares={declares} /> : null}
        </>
      ) : failed ? (
        <ErrorState
          size="sm"
          title={t('loadFailed')}
          action={
            <Button
              variant="outline"
              onClick={() => {
                void grantsQuery.refetch();
                void accessQuery.refetch();
              }}
            >
              {tCommon('retry')}
            </Button>
          }
        />
      ) : (
        <div className="space-y-2">
          <Skeleton className="h-14 w-full rounded-lg" />
          <Skeleton className="h-14 w-full rounded-lg" />
        </div>
      )}
    </AccessModal>
  );
}
