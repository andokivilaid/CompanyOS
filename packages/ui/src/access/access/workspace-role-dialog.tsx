'use client';

/**
 * Change a person's one role in a workspace (design.md C3):
 * `PATCH /v1/workspaces/:id/members/:userId {role}`. The ladder is Owner >
 * Admin > Manager > Member; the server writes the storage each rung needs, and
 * only an owner can make an owner.
 */

import { updateWorkspaceMemberRole, type WorkspaceRole } from '@kortix/sdk';
import { useCan, useFeatureFlag } from '@kortix/sdk/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldLabel } from '../../primitives/field';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { errorToast, successToast } from '../../primitives/toast';

/** The ladder, highest first. */
export const WORKSPACE_ROLE_LADDER: readonly WorkspaceRole[] = ['owner', 'admin', 'manager', 'member'];

/** The roles a caller may give: Owner only by an owner; Admin only with `member.update`. */
export function assignableWorkspaceRoles(input: { viewerIsOwner: boolean; canGrantAdmin: boolean }): WorkspaceRole[] {
  return WORKSPACE_ROLE_LADDER.filter(
    (role) => (role !== 'owner' || input.viewerIsOwner) && (role !== 'admin' || input.canGrantAdmin),
  );
}

/**
 * The line that says what a workspace role lets a person do with agents
 * (KRTX-5776), under `workspaces.roles`. With `path_access` on, the access on
 * `/Config/agents` in Files (the agent definitions, AD81; `/Agents` is each
 * agent's own drive) decides beside the role: a share or a role's
 * general access there lets a Member create an agent, and a lowered general
 * access holds a Manager's save. No setting there lowers an owner or an admin.
 * While the flag loads, the line says so too. `folderAccess`: that rule holds.
 */
export function useRoleAgentsKey(workspaceId: string, role: WorkspaceRole) {
  const flag = useFeatureFlag(workspaceId, 'path_access');
  const folderAccess = flag.enabled || flag.isLoading;
  const key =
    folderAccess && (role === 'member' || role === 'manager')
      ? (`${role}.agentsFolder` as const)
      : (`${role}.agents` as const);
  return { folderAccess, key };
}

export interface WorkspaceRoleDialogProps {
  workspaceId: string;
  target: { userId: string; label: string; role: WorkspaceRole } | null;
  onOpenChange: (open: boolean) => void;
  viewerIsOwner: boolean;
  canGrantAdmin: boolean;
  onDone?: () => void;
}

export function WorkspaceRoleDialog({
  workspaceId,
  target,
  onOpenChange,
  viewerIsOwner,
  canGrantAdmin,
  onDone,
}: WorkspaceRoleDialogProps) {
  const t = useTranslations('workspaces.roleDialog');
  const tRoles = useTranslations('workspaces.roles');
  const [picked, setPicked] = useState<WorkspaceRole | null>(null);
  const role = picked ?? target?.role ?? 'member';
  const roles = assignableWorkspaceRoles({ viewerIsOwner, canGrantAdmin });
  const agents = useRoleAgentsKey(workspaceId, role);
  // Without folder access, a custom role or a group grant can allow agents
  // beyond the Member role, and a change to Member keeps it. The server answers
  // for a person who is a Member now; for anyone else (or before it answers)
  // Member is the baseline. With folder access the probe answers IAM only.
  const probeMember = target?.role === 'member' && !agents.folderAccess;
  const memberAgents = useCan({ projectId: probeMember ? workspaceId : undefined }, 'project.agent.write', {
    userId: target?.userId,
  });
  const memberVerdictKnown = probeMember && !memberAgents.isLoading && !memberAgents.isError;
  const agentsLine =
    role !== 'member' || agents.folderAccess
      ? tRoles(agents.key)
      : !memberVerdictKnown
        ? t('agentsMemberBaseline')
        : memberAgents.allowed
          ? t('agentsByGrant')
          : tRoles('member.agents');

  const save = useMutation({
    mutationFn: () => updateWorkspaceMemberRole(workspaceId, target!.userId, role),
    onSuccess: () => {
      successToast(t('savedToast', { name: target?.label ?? '', role: tRoles(`${role}.label`) }));
      setPicked(null);
      onOpenChange(false);
      onDone?.();
    },
    onError: (error: Error) => errorToast(error.message || t('saveFailed')),
  });

  return (
    <Modal
      open={target !== null}
      onOpenChange={(open) => {
        if (save.isPending) return;
        if (!open) setPicked(null);
        onOpenChange(open);
      }}
    >
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('title', { name: target?.label ?? '' })}</ModalTitle>
          <ModalDescription>{t('description')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          <Field className="gap-1.5">
            <FieldLabel htmlFor="workspace-role">{t('roleLabel')}</FieldLabel>
            <Select value={role} onValueChange={(value) => setPicked(value as WorkspaceRole)} disabled={save.isPending}>
              <SelectTrigger id="workspace-role" className="w-full">
                <SelectValue>{tRoles(`${role}.label`)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {roles.map((value) => (
                  <SelectItem key={value} value={value} textValue={tRoles(`${value}.label`)}>
                    <span className="flex flex-col gap-0.5">
                      <span>{tRoles(`${value}.label`)}</span>
                      <span className="text-muted-foreground text-xs">{tRoles(`${value}.blurb`)}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription data-testid="workspace-role-agents">{agentsLine}</FieldDescription>
          </Field>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="outline"
            disabled={save.isPending}
            onClick={() => {
              setPicked(null);
              onOpenChange(false);
            }}
          >
            {t('cancel')}
          </Button>
          <Button
            className="gap-1.5"
            disabled={save.isPending || role === target?.role}
            onClick={() => save.mutate()}
          >
            {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
