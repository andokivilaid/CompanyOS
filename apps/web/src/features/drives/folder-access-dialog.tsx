'use client';

import { Button } from '@kortix/ui/button';
import { Field, FieldLabel } from '@kortix/ui/field';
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
import { Skeleton } from '@kortix/ui/skeleton';
import { useAuth } from '@/features/providers/auth-provider';
import {
  EMPTY_PRINCIPAL_SELECTION,
  type PrincipalSelection,
} from '@kortix/ui/access/access/principal-picker';
import { AudienceChoice, PrincipalPicker } from '@kortix/ui/access';
import { useFolderAccess } from '@kortix/ui/files';
import { useTranslations } from '@/i18n/use-translations';
import type { FolderAccessView, FolderGrant } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { LockIcon, UsersThreeIcon, XIcon } from '@phosphor-icons/react';
import { useId, useMemo, useState } from 'react';

import { AccessRow, DerivedAccessRow, GrantAvatar, LevelSelect, NotGrantableNote, folderName, levelKey } from './access-rows';
import { ConfigAccessForm } from './config-access-form';
import {
  type FolderAccessDraft,
  type FolderShareMode,
  type NamedAccess,
  type SharePrincipalKind,
  filesListAudience,
  folderAudience,
  grantKey,
  isConfigAccess,
  isConfigTreePath,
  namedKey,
  planFilesList,
  planFolderAccess,
  sharePrincipalKinds,
} from './folder-audience';
import { SHARE_PICK_LEVEL, usePickedPrincipals } from './use-picked-principals';
import { useSaveAccess } from './use-save-access';

export { AccessRow, DerivedAccessRow, GrantAvatar, NotGrantableNote, folderName } from './access-rows';

/**
 * Who gets one path of Files.
 *
 * - `path_access` off: which agents get the folder, as before: none (admins
 *   only; in a person's own folder, only them) or specific agents, each at
 *   view, edit or share. Every session of a picked agent mounts the folder,
 *   and everyone who may use that agent can open it.
 * - `path_access` on, a Files folder: people and teams too (agents while
 *   `shared_drives` is on). `/Project` follows repository access: agents only.
 * - `path_access` on, a config path (`/Config` and everything in it): its
 *   people, teams and agents, and its general access ({@link ConfigAccessForm}).
 *
 * Nothing is written until Save, and the server checks every write.
 */
export function FolderAccessDialog({
  driveId,
  projectId,
  accountId = '',
  path,
  open,
  onOpenChange,
  sharedDrives = true,
}: {
  driveId: string;
  projectId: string;
  /** The workspace's account: the roles general access may name. */
  accountId?: string;
  path: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `shared_drives` is on: a Files folder is shared with agents. */
  sharedDrives?: boolean;
}) {
  const t = useTranslations('drives');
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  const access = useFolderAccess(driveId, path, open);
  const ready = open && !!access.data && access.data.path === path;
  const config = pathAccess && (ready ? isConfigAccess(access.data!) : isConfigTreePath(path));
  const kinds = sharePrincipalKinds({ pathAccess, sharedDrives, config, path });
  const people = kinds.includes('member');
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      {/* `path_access` off keeps the dialog as it was; on, it takes the Modal defaults (kortix-design-system overlays.md). */}
      <ModalContent className={pathAccess ? undefined : 'sm:max-w-lg'}>
        <ModalHeader>
          <ModalTitle>{t('shareTitle', { name: folderName(path, t) })}</ModalTitle>
          <ModalDescription>
            {config ? t('folderShare.configDescription') : people ? t('folderShare.description') : t('folderAccessDescription')}
          </ModalDescription>
        </ModalHeader>
        {ready && config ? (
          <ConfigAccessForm
            key={path}
            driveId={driveId}
            projectId={projectId}
            accountId={accountId}
            path={path}
            view={access.data!}
            onDone={() => onOpenChange(false)}
          />
        ) : ready ? (
          <FolderAccessForm
            // A fresh draft for every folder and every opening (closing unmounts the form). Never key on
            // the fetch time: every drive mutation on the page refetches the grants mid-edit.
            key={path}
            driveId={driveId}
            projectId={projectId}
            path={path}
            grants={access.data!.grants}
            view={access.data!}
            canManage={access.data!.access === 'manage' && access.data!.grantable}
            grantable={access.data!.grantable}
            kinds={kinds}
            pathAccess={pathAccess}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <ModalBody>
            <Skeleton className="h-40 w-full" />
          </ModalBody>
        )}
      </ModalContent>
    </Modal>
  );
}

function FolderAccessForm({
  driveId,
  projectId,
  path,
  grants,
  view,
  canManage,
  grantable,
  kinds,
  pathAccess,
  onDone,
}: {
  driveId: string;
  projectId: string;
  path: string;
  grants: FolderGrant[];
  /** The access read: its "Can list" rows (AD82) when the folder takes general access. */
  view: FolderAccessView;
  canManage: boolean;
  grantable: boolean;
  /** Whom the picker offers. */
  kinds: SharePrincipalKind[];
  /** `path_access` is on: people and teams join, a pick starts at {@link SHARE_PICK_LEVEL}, a refusal names its code. */
  pathAccess: boolean;
  onDone: () => void;
}) {
  const t = useTranslations('drives');
  const id = useId();
  const { user } = useAuth();
  const current = useMemo(() => folderAudience(grants), [grants]);
  // Until the person edits, the draft follows the server, so a refetch that lands after opening
  // (a cached copy refreshed) shows. Once edited, a refetch keeps the edit.
  const [edited, setEdited] = useState<FolderAccessDraft | null>(null);
  const draft: FolderAccessDraft = edited ?? {
    // A grant to everyone is not served any more; a stale one reads as none.
    // Nothing shared: a derived audience (/Project follows repository access) is the same choice.
    mode: current.mode === 'everyone' || current.mode === 'derived' ? 'restricted' : current.mode,
    everyoneLevel: current.everyoneLevel,
    named: current.named,
  };
  const setDraft = (update: (d: FolderAccessDraft) => FolderAccessDraft) => setEdited((e) => update(e ?? draft));
  const pick = usePickedPrincipals(driveId, projectId, canManage, kinds);
  const { saving, save } = useSaveAccess(driveId, path, pathAccess);
  // People and teams join the list: the words name them; without them, the words name agents, as before.
  const people = kinds.includes('member');
  const withAgents = kinds.includes('agent');

  // AD82: "Can list" for everyone in the workspace, on a folder that takes general access.
  const list = useMemo(() => filesListAudience(view), [view]);
  const [listed, setListed] = useState<boolean | null>(null);
  const listedNow = listed ?? !!(list.own ?? list.inherited);
  const listPlan = planFilesList(list, listedNow);
  const named = planFolderAccess(current, draft);
  const plan = { put: [...named.put, ...listPlan.put], remove: [...named.remove, ...listPlan.remove] };
  const dirty = plan.put.length + plan.remove.length > 0;
  const locked = !canManage || saving;

  // A folder a derived grant covers is never "admins only": /Project follows repository access.
  const repository = current.derivedReason === 'repository';
  const restrictedLabel = current.owner
    ? current.owner.principalId === user?.id
      ? t('audienceOnlyYou')
      : t('audienceOnlyOwner', { name: current.owner.label })
    : current.derivedReason
      ? t(repository ? 'followsRepository' : 'givenByKortix')
      : t('audienceAdmins');
  const restrictedDescription = current.owner
    ? t('audienceOwnerDescription')
    : current.derivedReason
      ? t(repository ? 'audienceRepositoryDescription' : 'audienceDerivedDescription')
      : people
        ? t('folderShare.audienceAdminsDescription')
        : t('audienceAdminsDescription');
  const restrictedResult = current.derivedReason ? t(repository ? 'resultRepository' : 'resultDerived') : t('resultAdmins');

  // New picks join the list (at "Can edit" with the flag off); the picker itself stays empty.
  const onPick = (next: PrincipalSelection) => {
    const fresh = pick(next, pathAccess ? SHARE_PICK_LEVEL : 'write', new Set(draft.named.map(namedKey)));
    if (fresh.length) setDraft((d) => ({ ...d, mode: d.mode === 'restricted' ? 'specific' : d.mode, named: [...d.named, ...fresh] }));
  };

  const showNamed = draft.mode !== 'restricted';
  const result =
    draft.mode === 'restricted' || draft.named.length === 0
        ? current.owner
          ? restrictedLabel
          : restrictedResult
        : people
          ? t('folderShare.resultSpecific', { count: draft.named.length })
          : t('resultSpecific', { count: draft.named.length });

  return (
    <>
      <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
        {!grantable ? (
          <NotGrantableNote path={path} grants={grants} textClassName="text-muted-foreground text-sm" />
        ) : (
          <>
            <AudienceChoice<FolderShareMode>
              label={t('whoCanAccess')}
              value={draft.mode}
              onChange={(mode) => setDraft((d) => ({ ...d, mode }))}
              disabled={locked}
              options={[
                { value: 'restricted', label: restrictedLabel, description: restrictedDescription },
                {
                  value: 'specific',
                  label: people ? t('folderShare.audienceSpecific') : t('audienceSpecific'),
                  description: people
                    ? t(withAgents ? 'folderShare.audienceSpecificDescription' : 'folderShare.audienceSpecificPeopleDescription')
                    : t('audienceSpecificDescription'),
                },
              ]}
            />

            {current.derived.length > 0 ? (
              <ul className="space-y-2">
                {current.derived.map((g) => (
                  <DerivedAccessRow key={grantKey(g)} grant={g} />
                ))}
              </ul>
            ) : null}

            {showNamed ? (
              <Field className="gap-1.5">
                <FieldLabel>{people ? t('folderShare.peopleWithAccess') : t('peopleWithAccess')}</FieldLabel>
                {draft.named.length > 0 ? (
                  <ul className="space-y-2">
                    {draft.named.map((n) => (
                      <AccessRow
                        key={namedKey(n)}
                        avatar={<GrantAvatar type={n.type} label={n.label} />}
                        label={n.type === 'agent' ? t('agentLabel', { name: n.label }) : n.label}
                        meta={n.type === 'agent' ? t('agentMountsMeta') : n.type === 'group' ? t('teamMeta') : undefined}
                        action={
                          canManage ? (
                            <div className="flex items-center gap-1">
                              <LevelSelect
                                // With `path_access` on every level label fits; off, the select keeps its width.
                                wide={pathAccess}
                                value={n.level}
                                disabled={locked}
                                label={t('levelFor', { name: n.label })}
                                onChange={(level) =>
                                  setDraft((d) => ({
                                    ...d,
                                    named: d.named.map((x) => (namedKey(x) === namedKey(n) ? { ...x, level } : x)),
                                  }))
                                }
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="shrink-0"
                                aria-label={t('removeAccess', { name: n.label })}
                                disabled={locked}
                                onClick={() =>
                                  setDraft((d) => ({ ...d, named: d.named.filter((x) => namedKey(x) !== namedKey(n)) }))
                                }
                              >
                                <XIcon className="size-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <span className="text-muted-foreground shrink-0 text-xs">{t(levelKey(n.level, isConfigTreePath(path)))}</span>
                          )
                        }
                      />
                    ))}
                  </ul>
                ) : null}
                {canManage && kinds.length > 0 ? (
                  <PrincipalPicker
                    scope={{ kind: 'project', projectId }}
                    selection="multi"
                    kinds={kinds}
                    // A person already listed is not offered again (none while the picker offers agents only).
                    excludeUserIds={people ? draft.named.filter((n) => n.type === 'user').map((n) => n.id) : undefined}
                    value={EMPTY_PRINCIPAL_SELECTION}
                    onChange={onPick}
                    disabled={locked}
                    autoFocus={false}
                    searchPlaceholder={
                      people ? t(withAgents ? 'folderShare.addPeopleAgents' : 'folderShare.addPeople') : t('addAccess')
                    }
                  />
                ) : null}
              </Field>
            ) : null}

            {list.takes ? (
              <Field className="gap-1.5">
                <FieldLabel>{t('folderShare.generalTitle')}</FieldLabel>
                <ul className="space-y-2" data-testid="files-general-access">
                  <AccessRow
                    avatar={<EntityAvatar icon={UsersThreeIcon} label={t('folderShare.everyone')} size="sm" />}
                    label={t('folderShare.everyone')}
                    // A folder above lists it: a folder below cannot take that away.
                    meta={list.inherited ? t('inheritedFrom', { path: list.inherited.path }) : undefined}
                    action={
                      canManage && !list.inherited ? (
                        <LevelSelect<'list' | 'none'>
                          allowNone
                          allowList
                          only={['none', 'list']}
                          value={listedNow ? 'list' : 'none'}
                          disabled={locked}
                          label={t('levelFor', { name: t('folderShare.everyone') })}
                          onChange={(level) => setListed(level === 'list')}
                        />
                      ) : (
                        <span className="text-muted-foreground shrink-0 text-xs">
                          {listedNow ? t('level.list') : t('folderShare.noAccess')}
                        </span>
                      )
                    }
                  />
                </ul>
              </Field>
            ) : null}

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
                      action={<span className="text-muted-foreground shrink-0 text-xs">{t(levelKey(g.level, isConfigTreePath(path)))}</span>}
                    />
                  ))}
                </ul>
              </Field>
            ) : null}

            <p className="text-muted-foreground text-xs" data-testid="folder-access-result">
              {result}
            </p>
            {!canManage ? (
              <p className="text-muted-foreground text-xs">{people ? t('folderShare.viewOnly') : t('viewOnlyAccess')}</p>
            ) : null}
          </>
        )}
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onDone}>
          {t('cancel')}
        </Button>
        {canManage ? (
          <Button type="button" className="gap-1.5" disabled={!dirty || saving} onClick={() => void save(plan, onDone)}>
            {saving ? <Loading /> : null}
            {t('save')}
          </Button>
        ) : null}
      </ModalFooter>
    </>
  );
}
