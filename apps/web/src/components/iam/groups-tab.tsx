'use client';

import { useTranslations } from '@/i18n/use-translations';

// Groups tab on the account page. A picker (the list) or, when the hub's
// `?group=<id>` param is set, that group's `GroupAccessPanel` — the exact
// split `AccessProjectsTab` uses for `?project=<id>`. Opening a group used to
// leave the hub for a standalone route, which dropped the left rail and read
// as a different product next to the project panel; now it stays in the pane.
//
// The list is the Members table (`member-table.tsx`): one toolbar, one head,
// one row recipe on every People tab. Only `CreateGroupDialog` stays local: it DEFINES a
// group, it does not grant access, so it is not an `AccessDialog` mode.

import { contract, invalidatePermissionProbes } from '@kortix/sdk/react';
import { ArrowRightIcon, TrashIcon, UsersIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useMemo, useState } from 'react';

import { EnterpriseUpsell } from '@/components/iam/enterprise-upsell';
import { GroupAccessPanel } from '@/components/iam/group-access-panel';
import { SettingsPageHeader, useSettingsPageColumn, useSettingsPageTitle } from '@kortix/ui/settings-section-header';
import { Badge } from '@kortix/ui/badge';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { errorToast, successToast } from '@kortix/ui/toast';
import { SettingsEmpty } from '@kortix/ui/settings-row';
import { ErrorState } from '@kortix/ui/error-state';
import { RBAC_UPSELL_MESSAGE } from '@kortix/ui/access/access/index';
import {
  MemberTableHead,
  MemberTableRow,
  MemberTableSkeleton,
  PeopleToolbar,
  PeopleToolbarAction,
} from '@/features/accounts/hub/member-table';
import { type AccountGroup, createGroup, deleteGroup, listGroups } from '@/lib/iam-client';

interface GroupsTabProps {
  accountId: string;
  /** Drives visibility of the "Create a group" button and the per-row
   * delete option. Sourced from a usePermission(group.create) probe at
   * the page level so plain admins with explicit policies see it too. */
  canCreate: boolean;
  /** Whether the account's tier carries the `rbac` entitlement. Creating a
   * group is gated on it server-side (deleting is not — cleanup is always
   * allowed), so the create action is disabled here rather than left to
   * fail with a 402 on submit. */
  rbacEnabled: boolean;
  /** `role.read` / `policy.read` — the leaves `GET .../iam/roles` and
   * `GET .../iam/policies` assert. Forwarded to `GroupAccessPanel`, which is
   * the only thing here that reads either. PERMISSION, a different axis from
   * the `rbacEnabled` entitlement above: the hub resolves both in its one
   * batched probe, so this thread costs no extra request. */
  canReadRoles: boolean;
  canReadPolicies: boolean;
  /** Group member rows: account name for the role dialog copy. */
  accountName?: string;
  /** Group member rows hide "Edit access" on the caller's own row. */
  currentUserId: string;
  /** `member.update` — group member rows offer "Edit access" (account role). */
  canUpdateRole: boolean;
  /** `member.read` — "View access" on another member's row. */
  canReadMembers: boolean;
  /** Group member rows: "View access" opens that member's panel. */
  onSelectMember: (userId: string) => void;
  /** null = show the group list. A group id = show that group's access panel.
   *  Controlled by the account page's `?group=` param, exactly like
   *  `AccessProjectsTab`'s `?project=`. */
  selectedGroupId: string | null;
  onSelectGroup: (id: string | null) => void;
}

export function GroupsTab({
  accountId,
  canCreate,
  rbacEnabled,
  canReadRoles,
  canReadPolicies,
  accountName,
  currentUserId,
  canUpdateRole,
  canReadMembers,
  onSelectMember,
  selectedGroupId,
  onSelectGroup,
}: GroupsTabProps) {
  if (selectedGroupId) {
    return (
      <GroupAccessPanel
        key={selectedGroupId}
        accountId={accountId}
        groupId={selectedGroupId}
        rbacEnabled={rbacEnabled}
        canReadRoles={canReadRoles}
        canReadPolicies={canReadPolicies}
        accountName={accountName}
        currentUserId={currentUserId}
        canUpdateRole={canUpdateRole}
        canReadMembers={canReadMembers}
        onSelectMember={onSelectMember}
        onBack={() => onSelectGroup(null)}
      />
    );
  }
  return (
    <GroupsList
      accountId={accountId}
      canCreate={canCreate}
      rbacEnabled={rbacEnabled}
      onSelectGroup={onSelectGroup}
    />
  );
}

function GroupsList({
  accountId,
  canCreate,
  rbacEnabled,
  onSelectGroup,
}: {
  accountId: string;
  canCreate: boolean;
  rbacEnabled: boolean;
  onSelectGroup: (id: string) => void;
}) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  // Inside Workspace settings the h1 is the rail row's label.
  const settingsTitle = useSettingsPageTitle();
  const onSettingsPage = useSettingsPageColumn() !== null;
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<AccountGroup | null>(null);

  const groupsQuery = useQuery({
    queryKey: ['account-groups', accountId],
    queryFn: () => listGroups(accountId),
    ...contract('directory'),
  });

  const deleteMutation = useMutation({
    mutationFn: (groupId: string) => deleteGroup(accountId, groupId),
    onSuccess: () => {
      successToast(tHardcodedUi.raw('i18nComplete.textff2857a72bfa'));
      void invalidatePermissionProbes(queryClient, { accountId });
      queryClient.invalidateQueries({ queryKey: ['account-groups', accountId] });
      setDeleteTarget(null);
    },
    onError: (err: Error) =>
      errorToast(err.message || tHardcodedUi.raw('i18nComplete.text7924ed958d5b')),
  });

  const filtered = useMemo(() => {
    const all = groupsQuery.data ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (g) =>
        g.name.toLowerCase().includes(q) || (g.description?.toLowerCase().includes(q) ?? false),
    );
  }, [groupsQuery.data, search]);

  const total = groupsQuery.data?.length ?? 0;
  const settled = !groupsQuery.isLoading && !groupsQuery.isError;
  // A tier without `rbac` and no groups has nothing to manage here: the page
  // is the Enterprise upsell alone, never an empty "No groups yet" list.
  // Groups that already exist (made before a downgrade, or synced) still list,
  // so they can be opened and cleaned up — deleting is never gated.
  const upsellOnly = settled && !rbacEnabled && total === 0;

  // The toolbar's action, in the same place and style as Members' Invite.
  // Without `rbac` it stays in place, disabled, with the reason on hover.
  const createAction = canCreate ? (
    <PeopleToolbarAction
      label={tHardcodedUi.raw('i18nComplete.textdf796c655f6f')}
      onClick={() => setCreateOpen(true)}
      disabledHint={rbacEnabled ? undefined : RBAC_UPSELL_MESSAGE}
    />
  ) : undefined;

  // Stays in the hub: the account page turns this into
  // `?tab=groups&group=<id>` and mounts `GroupAccessPanel` in this same pane.
  const openGroup = onSelectGroup;

  return (
    // The Members recipe (`AccountPane` + `MembersCard`): header, then the
    // toolbar and the table, so the search field and the action sit at the
    // same place on every People tab.
    <div className="space-y-5">
      <SettingsPageHeader
        title={settingsTitle ?? tHardcodedUi.raw('i18nComplete.text39bbb719fa2b')}
        // The settings page draws People's tabs under
        // the title; there the tab carries no subtitle, as Members and Roles.
        description={
          onSettingsPage
            ? undefined
            : tHardcodedUi.raw('autoComponentsIamGroupsTabJsxAttrDescriptionBundleMembersTogether2839aadc')
        }
      />

      <div className="space-y-3">
        {groupsQuery.isError ? null : (
          <PeopleToolbar
            search={search}
            onSearchChange={setSearch}
            placeholder={tHardcodedUi.raw('i18nComplete.text6b6482a28be8')}
            // Search narrows a list. With no groups there is nothing to narrow.
            searchDisabled={total === 0}
            action={createAction}
          />
        )}

        {upsellOnly ? <EnterpriseUpsell feature="groups" accountId={accountId} /> : null}

        {groupsQuery.isError && (
          <ErrorState
            size="sm"
            title={tHardcodedUi.raw('i18nComplete.textab76ead329cc')}
            description={(groupsQuery.error as Error)?.message}
            action={
              <Button variant="outline" onClick={() => groupsQuery.refetch()}>
                {tHardcodedUi.raw('i18nComplete.text942087cc2d41')}
              </Button>
            }
          />
        )}

        {groupsQuery.isLoading && (
          // The loaded table's head and rows, so the groups paint in place.
          <MemberTableSkeleton
            rows={3}
            emailHeader={tHardcodedUi.raw('i18nComplete.text1044a4c056d0')}
            roleHeader={tHardcodedUi.raw('i18nComplete.text04e2a9728af7')}
          />
        )}

        {settled && !upsellOnly && filtered.length === 0 && (
          <SettingsEmpty>
            {search
              ? tHardcodedUi.raw('i18nComplete.text912c257cf5b2')
              : tHardcodedUi.raw('i18nComplete.text07514d065adb')}
          </SettingsEmpty>
        )}

        {settled && filtered.length > 0 && (
          // The Members table: same head, same rows. `-ml-9`: the (empty)
          // select gutter hangs outside the content edge, so avatars meet the
          // toolbar's left edge.
          <div
            role="table"
            aria-label={tHardcodedUi.raw('i18nComplete.text39bbb719fa2b')}
            className="-ml-2 sm:-ml-9"
          >
            <MemberTableHead
              emailHeader={tHardcodedUi.raw('i18nComplete.text1044a4c056d0')}
              roleHeader={tHardcodedUi.raw('i18nComplete.text04e2a9728af7')}
            />
            <div role="rowgroup">
              {filtered.map((g) => (
                <MemberTableRow
                  key={g.group_id}
                  onOpen={() => openGroup(g.group_id)}
                  openLabel={g.name}
                  avatar={<EntityAvatar icon={UsersIcon} size="sm" />}
                  name={g.name}
                  email={String(g.member_count ?? 0)}
                  tags={
                    g.source === 'scim' ? (
                      <Badge
                        variant="outline"
                        size="sm"
                        title={tHardcodedUi.raw('i18nComplete.text2aa5f5cc5cac')}
                      >
                        {tHardcodedUi.raw('i18nComplete.text2d83971aa73e')}
                      </Badge>
                    ) : null
                  }
                  role={null}
                  roleCell={
                    <span className="text-muted-foreground text-sm tabular-nums">
                      {g.project_count ?? 0}
                    </span>
                  }
                  kebabLabel={tHardcodedUi('i18nComplete.text33da220b1a34', { value0: g.name })}
                  kebab={[
                    {
                      label: tHardcodedUi.raw('i18nComplete.texted077f3d8125'),
                      icon: <ArrowRightIcon className="size-3.5" />,
                      onSelect: () => openGroup(g.group_id),
                    },
                    ...(canCreate
                      ? [
                          {
                            label: tHardcodedUi.raw('i18nComplete.text3f7374ac08ea'),
                            icon: <TrashIcon className="size-3.5" />,
                            variant: 'destructive' as const,
                            separated: true,
                            onSelect: () => setDeleteTarget(g),
                          },
                        ]
                      : []),
                  ]}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      <CreateGroupDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        accountId={accountId}
        onCreated={onSelectGroup}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={tHardcodedUi.raw('i18nComplete.text3f7374ac08ea')}
        description={
          deleteTarget
            ? tHardcodedUi('i18nComplete.text44db009e7d12', { value0: deleteTarget.name })
            : ''
        }
        confirmLabel={tHardcodedUi.raw('i18nComplete.text3f7374ac08ea')}
        confirmVariant="destructive"
        isPending={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget.group_id);
        }}
      />
    </div>
  );
}

function CreateGroupDialog({
  open,
  onOpenChange,
  accountId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountId: string;
  /** Opens the brand-new group's panel in the hub — no route change. */
  onCreated: (groupId: string) => void;
}) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  const createMutation = useMutation({
    mutationFn: () =>
      createGroup(accountId, { name: name.trim(), description: description.trim() || undefined }),
    onSuccess: (group) => {
      successToast(tHardcodedUi.raw('i18nComplete.textda74d185ef7c'));
      queryClient.invalidateQueries({ queryKey: ['account-groups', accountId] });
      setName('');
      setDescription('');
      onOpenChange(false);
      onCreated(group.group_id);
    },
    onError: (err: Error) =>
      errorToast(err.message || tHardcodedUi.raw('i18nComplete.text8848db900667')),
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || createMutation.isPending) return;
    createMutation.mutate();
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (createMutation.isPending) return;
        if (!next) {
          setName('');
          setDescription('');
        }
        onOpenChange(next);
      }}
    >
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{tHardcodedUi.raw('i18nComplete.texte3c4877576de')}</ModalTitle>
          <ModalDescription>
            {tHardcodedUi.raw(
              'componentsIamGroupsTab.line311JsxTextGroupsBundleMembersTogetherAttachPermissionPoliciesTo',
            )}
          </ModalDescription>
        </ModalHeader>
        <form onSubmit={handleSubmit}>
          <ModalBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="group-name">
                {tHardcodedUi.raw('i18nComplete.text762ebb70ef0e')}
              </Label>
              <Input
                id="group-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tHardcodedUi.raw('i18nComplete.text729bb48d0f86')}
                maxLength={128}
                autoFocus
                required
                disabled={createMutation.isPending}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="group-description">
                {tHardcodedUi.raw('i18nComplete.text526e0087cc3f')}{' '}
                <span className="text-muted-foreground text-xs font-normal">
                  {tHardcodedUi.raw('i18nComplete.text0059798b7f70')}
                </span>
              </Label>
              <Input
                id="group-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tHardcodedUi.raw('i18nComplete.text8ddb6af74aaf')}
                maxLength={256}
                disabled={createMutation.isPending}
              />
            </div>
          </ModalBody>
          <ModalFooter className="sm:justify-between">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={createMutation.isPending}
            >
              {tHardcodedUi.raw('i18nComplete.text19766ed6ccb2')}
            </Button>
            <Button
              type="submit"
              disabled={!name.trim() || createMutation.isPending}
              className="gap-1.5"
            >
              {createMutation.isPending && <Loading className="size-4 shrink-0" />}
              {tHardcodedUi.raw('i18nComplete.text35be9c541d68')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
