'use client';

import { Alert, AlertDescription } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { Field, FieldLabel } from '@kortix/ui/field';
import Loading from '@kortix/ui/loading';
import { ModalBody, ModalFooter } from '@kortix/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { useAccountRoles } from '@kortix/ui/access/access/index';
import { EMPTY_PRINCIPAL_SELECTION, type PrincipalSelection } from '@kortix/ui/access/access/principal-picker';
import { PrincipalPicker } from '@kortix/ui/access';
import { useTranslations } from '@/i18n/use-translations';
import type { FolderAccessView, FolderGeneralLevel, FolderLevel } from '@kortix/sdk';
import { IdentificationBadgeIcon, UsersThreeIcon, XIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { AccessRow, GrantAvatar, LevelSelect, levelKey } from './access-rows';
import { SHARE_PICK_LEVEL, usePickedPrincipals } from './use-picked-principals';
import {
  type ConfigAccessDraft,
  type NamedAccess,
  configAudience,
  generalAudienceAt,
  generalRoleId,
  grantKey,
  isGeneralAccessRole,
  isGeneralRoleTree,
  maxLevel,
  namedKey,
  planConfigAccess,
  rowNamesRole,
  warnsAgentEdit,
  workspaceRowFor,
} from './folder-audience';
import { useSaveAccess } from './use-save-access';

const CONFIG_KINDS = ['member', 'group', 'agent'] as const;

/**
 * Who reaches one path of the workspace config in Files (`/Config` and
 * everything in it; `path_access` on): its people, teams and agents, each at
 * view, edit or share; and its general access, which a person with share
 * edits: everyone in the workspace on any path, each role that gets more on
 * an area folder or an entry directly in `/Config` only
 * ({@link isGeneralRoleTree}). Rows set above show, muted, and only add.
 */
export function ConfigAccessForm({
  driveId,
  projectId,
  accountId,
  path,
  view,
  onDone,
}: {
  driveId: string;
  projectId: string;
  accountId: string;
  path: string;
  view: FolderAccessView;
  onDone: () => void;
}) {
  const t = useTranslations('drives');
  const current = useMemo(() => configAudience(view), [view]);
  // Until the person edits, the draft follows the server; once edited, a refetch keeps the edit.
  const [edited, setEdited] = useState<ConfigAccessDraft | null>(null);
  const draft: ConfigAccessDraft = edited ?? { named: current.named, workspace: current.workspace, roles: current.roles };
  const setDraft = (update: (d: ConfigAccessDraft) => ConfigAccessDraft) => setEdited((e) => update(e ?? draft));

  const canManage = view.access === 'manage';
  const editGeneral = canManage && current.generalStored;
  const roleRows = isGeneralRoleTree(path);
  const pick = usePickedPrincipals(driveId, projectId, canManage, CONFIG_KINDS);
  const roles = useAccountRoles(accountId, editGeneral && roleRows);
  const { saving, save } = useSaveAccess(driveId, path, true);
  const plan = planConfigAccess(current, draft);
  const dirty = plan.put.length + plan.remove.length > 0;
  const locked = !canManage || saving;

  const onPick = (next: PrincipalSelection) => {
    const fresh = pick(next, SHARE_PICK_LEVEL, new Set(draft.named.map(namedKey)));
    if (fresh.length) setDraft((d) => ({ ...d, named: [...d.named, ...fresh] }));
  };
  const setNamed = (n: NamedAccess, level: FolderLevel | null) =>
    setDraft((d) => ({
      ...d,
      named: level ? d.named.map((x) => (namedKey(x) === namedKey(n) ? { ...x, level } : x)) : d.named.filter((x) => namedKey(x) !== namedKey(n)),
    }));

  // Everyone in the workspace: the level a person sees is this path's row or the best row above.
  const everyone = maxLevel(draft.workspace, current.workspaceInherited.level);
  // Never more than decision AD45 grants: on an agent's file, the people who may use that agent.
  const reach = generalAudienceAt(path);
  const everyoneLabel = reach.kind === 'agentUsers' ? t('folderInfo.audienceAgentUsers', { agent: reach.agent }) : t('folderShare.everyone');
  const everyoneMeta =
    reach.kind === 'agents'
      ? t('folderShare.everyoneAgentsMeta')
      : current.workspaceInherited.path && draft.workspace === 'none'
        ? t('inheritedFrom', { path: current.workspaceInherited.path })
        : undefined;
  const generalLevel = current.generalStored ? everyone : (view.generalAccess?.others ?? 'none');
  const addable = (roles.data ?? []).filter(
    (r) => isGeneralAccessRole(r, accountId) && !draft.roles.some((x) => rowNamesRole(x, r)),
  );

  // AD96: a config path names each level by what a save does there.
  const levelText = (level: FolderGeneralLevel | 'none') => (
    <span className="text-muted-foreground shrink-0 text-xs">{level === 'none' ? t('folderShare.noAccess') : t(levelKey(level, true))}</span>
  );
  // AD82: "Can list" for everyone in the workspace. Not on the agents area, where each person reaches only the agents they may use (AD45).
  const listable = reach.kind === 'workspace';
  const removeButton = (name: string, onClick: () => void) => (
    <Button type="button" variant="ghost" size="icon" className="shrink-0" aria-label={t('removeAccess', { name })} disabled={locked} onClick={onClick}>
      <XIcon className="size-3.5" />
    </Button>
  );

  return (
    <>
      <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
        <Field className="gap-1.5">
          <FieldLabel>{t('folderShare.peopleWithAccess')}</FieldLabel>
          {draft.named.length > 0 || current.fixed.length > 0 ? (
            <ul className="space-y-2">
              {draft.named.map((n) => (
                <AccessRow
                  key={namedKey(n)}
                  avatar={<GrantAvatar type={n.type} label={n.label} />}
                  label={n.type === 'agent' ? t('agentLabel', { name: n.label }) : n.label}
                  meta={n.type === 'group' ? t('teamMeta') : undefined}
                  action={
                    canManage ? (
                      <div className="flex items-center gap-1">
                        <LevelSelect config value={n.level} disabled={locked} label={t('levelFor', { name: n.label })} onChange={(level) => setNamed(n, level)} />
                        {removeButton(n.label, () => setNamed(n, null))}
                      </div>
                    ) : (
                      levelText(n.level)
                    )
                  }
                />
              ))}
              {current.fixed.map((g) => (
                <AccessRow
                  key={grantKey(g)}
                  muted
                  avatar={<GrantAvatar type={g.principalType} label={g.label} />}
                  label={g.principalType === 'agent' ? t('agentLabel', { name: g.label }) : g.label}
                  meta={t('givenByKortix')}
                  action={levelText(g.level)}
                />
              ))}
            </ul>
          ) : null}
          {canManage ? (
            <PrincipalPicker
              scope={{ kind: 'project', projectId }}
              selection="multi"
              kinds={[...CONFIG_KINDS]}
              // A person already listed is not offered again.
              excludeUserIds={draft.named.filter((n) => n.type === 'user').map((n) => n.id)}
              value={EMPTY_PRINCIPAL_SELECTION}
              onChange={onPick}
              disabled={locked}
              autoFocus={false}
              searchPlaceholder={t('folderShare.addPeopleAgents')}
            />
          ) : null}
        </Field>

        <Field className="gap-1.5">
          <FieldLabel>{t('folderShare.generalTitle')}</FieldLabel>
          <ul className="space-y-2" data-testid="general-access">
            <AccessRow
              avatar={<EntityAvatar icon={UsersThreeIcon} label={everyoneLabel} size="sm" />}
              label={everyoneLabel}
              meta={everyoneMeta}
              action={
                editGeneral ? (
                  <LevelSelect<FolderGeneralLevel | 'none'>
                    allowNone
                    allowList={listable}
                    config
                    floor={current.workspaceInherited.level}
                    value={everyone}
                    disabled={locked}
                    label={t('levelFor', { name: everyoneLabel })}
                    onChange={(level) => setDraft((d) => ({ ...d, workspace: workspaceRowFor(current, level) }))}
                  />
                ) : (
                  levelText(generalLevel)
                )
              }
            />
            {draft.roles.map((r) => (
              <AccessRow
                key={r.roleId}
                avatar={<EntityAvatar icon={IdentificationBadgeIcon} label={r.label} size="sm" />}
                label={r.label}
                meta={t('folderShare.roleMeta')}
                action={
                  editGeneral ? (
                    <div className="flex items-center gap-1">
                      <LevelSelect<FolderGeneralLevel>
                        config
                        allowList={listable || r.level === 'list'}
                        value={r.level}
                        disabled={locked}
                        label={t('levelFor', { name: r.label })}
                        onChange={(level) => setDraft((d) => ({ ...d, roles: d.roles.map((x) => (x.roleId === r.roleId ? { ...x, level } : x)) }))}
                      />
                      {removeButton(r.label, () => setDraft((d) => ({ ...d, roles: d.roles.filter((x) => x.roleId !== r.roleId) })))}
                    </div>
                  ) : (
                    levelText(r.level)
                  )
                }
              />
            ))}
            {current.rolesInherited.map((r) => (
              <AccessRow
                key={r.grantId}
                muted
                avatar={<EntityAvatar icon={IdentificationBadgeIcon} label={r.label} size="sm" />}
                label={r.label}
                meta={t('inheritedFrom', { path: r.path })}
                action={levelText(r.level)}
              />
            ))}
          </ul>
          {editGeneral && roleRows && addable.length > 0 ? (
            <Select
              value=""
              disabled={locked}
              onValueChange={(roleId) => {
                const role = addable.find((r) => r.role_id === roleId);
                if (role) setDraft((d) => ({ ...d, roles: [...d.roles, { roleId: generalRoleId(role), label: role.name, level: SHARE_PICK_LEVEL }] }));
              }}
            >
              <SelectTrigger size="md" className="w-full" aria-label={t('folderShare.addRole')}>
                <SelectValue placeholder={t('folderShare.addRole')} />
              </SelectTrigger>
              <SelectContent>
                {addable.map((r) => (
                  <SelectItem key={r.role_id} value={r.role_id}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
        </Field>

        {current.inherited.length > 0 ? (
          <Field className="gap-1.5">
            <FieldLabel>{t('inheritedTitle')}</FieldLabel>
            <ul className="space-y-2">
              {current.inherited.map((g) => (
                <AccessRow
                  key={grantKey(g)}
                  muted
                  avatar={<GrantAvatar type={g.principalType} label={g.label} />}
                  label={g.principalType === 'agent' ? t('agentLabel', { name: g.label }) : g.label}
                  meta={t('inheritedFrom', { path: g.path })}
                  action={levelText(g.level)}
                />
              ))}
            </ul>
          </Field>
        ) : null}

        {warnsAgentEdit(path, plan) ? (
          <Alert variant="warning" data-testid="agent-edit-warning">
            <AlertDescription>{t('folderShare.agentEditWarning')}</AlertDescription>
          </Alert>
        ) : null}
        {!canManage ? <p className="text-muted-foreground text-xs">{t('folderShare.viewOnly')}</p> : null}
        {canManage && !current.generalStored ? <p className="text-muted-foreground text-xs">{t('folderShare.generalNotStored')}</p> : null}
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onDone}>
          {t('cancel')}
        </Button>
        {canManage ? (
          <Button type="button" className="gap-1.5" disabled={!dirty || saving} onClick={() => void save(plan, onDone)}>
            {saving ? <Loading className="size-3.5 shrink-0" /> : null}
            {t('save')}
          </Button>
        ) : null}
      </ModalFooter>
    </>
  );
}
