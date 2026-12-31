'use client';

import { driveDisplayLabel, driveLocationLabel, driveMountHint } from '../../files/drives/drive-display-label';
import type { AgentMount, DriveEntry, FolderLevel } from '@kortix/sdk';
import { useAgentMounts, useProjectMounts } from '@kortix/sdk/react';
import { CaretRightIcon, FoldersIcon, FolderSimpleIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { type ReactNode, useState } from 'react';

import { useDriveFolder, useFolderAccess, useProjectDrive, useShareFolder, useUnshareFolder } from '../../files/drives/use-drives';
import { useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { cn } from '../../internal/lib/utils';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast } from '../../primitives/toast';
import { ManageButton } from '../sections/view/agent-editor-access-fields';
import { EditorList, EditorSection, EditorSectionStyleProvider, SettingLabel } from '../sections/view/agent-editor-primitives';
import { CapabilityPageShell } from '../shared/capability-page-shell';
import { useLoadReveal } from '../shared/capability-skeleton';
import { SettingsListSkeleton, SkeletonButton } from '../shared/settings-list-skeleton';
import { SkeletonMark } from './agent-editor-skeleton';
import { FolderCrumbs, FolderTile } from './folder-crumbs';

/**
 * Drives as mounts, ONE component in two modes (Marko, 2026-10-27: "folder
 * mount based, exactly", "one component, agent-based or project-wide"):
 *
 *  - **Project** (Settings → Shared folders): the folders EVERY new session
 *    mounts, the ones shared with everyone in the project.
 *  - **Agent** (Access → Drives): what a new session of this agent mounts,
 *    its own folders plus the project's.
 *
 * Each row is one folder a new session mounts: where
 * it appears (`/drives/...`), which Files folder it is, who it comes through
 * (this agent, or everyone in the project) and whether it is read-only. The
 * list is the server's own plan (`GET /drives/:id/agents/:name/mounts`, the
 * functions a session boot runs), so it never guesses.
 *
 * Mounting, changing the level and unmounting share or unshare the folder
 * with the agent at once, the same grant Files > Share makes; they do not
 * wait for the page's Save. A folder that comes through the project is
 * changed in Files, where its sharing lives.
 */
export function AgentDrivesSection({
  projectId,
  agentName,
  ownPath,
  ownRow,
}: {
  projectId: string;
  /** Absent: the project's mounts (Project admin). */
  agentName?: string;
  /** The agent's own folder. The page shows it above this list, so the list leaves it out. */
  ownPath?: string;
  /** The agent's own folder as the list's first row (`kortix_v2_ux`): one list, with Add folder beside its title. */
  ownRow?: ReactNode;
}) {
  const t = useTranslations('agentMounts');
  const tDrive = useTranslations('drives');
  const tRow = useTranslations('agentSettings.nav.rows');
  const drive = useProjectDrive(projectId);
  const driveId = drive.data?.driveId ?? null;
  const agentPlan = useAgentMounts(agentName ? driveId : null, agentName ?? '');
  const projectPlan = useProjectMounts(agentName ? null : driveId);
  const plan = agentName ? agentPlan : projectPlan;
  const root = useFolderAccess(driveId, '/');
  // Mounting needs `manage` on the folder; someone who holds it at the top holds it below.
  const canMount = root.data?.access === 'manage';
  const [picking, setPicking] = useState(false);

  const own = ownPath ? `/${ownPath.split('/').filter(Boolean).join('/')}` : null;
  const mounts = (plan.data?.mounts ?? []).filter((mount) => mount.path !== own);
  const loading = drive.isLoading || plan.isLoading;
  const reveal = useLoadReveal(loading);
  const failed = !loading && (drive.isError || plan.isError || !driveId || !plan.data);
  const skippedLine =
    plan.data && plan.data.skipped.length > 0 ? (
      <p className="text-muted-foreground text-xs text-pretty">
        {t('skipped', { slots: plan.data.slots, list: plan.data.skipped.join(', ') })}
      </p>
    ) : null;
  let body;
  if (loading) {
    body = (
      <div aria-busy>
        <SettingsListSkeleton leading={<SkeletonMark />} line control={<SkeletonButton className="w-24" />} />
      </div>
    );
  } else if (drive.isError || plan.isError || !driveId || !plan.data) {
    body = (
      <ErrorState
        size="sm"
        title={agentName ? t('loadError') : t('projectLoadError')}
        action={
          <Button variant="outline" onClick={() => void plan.refetch()}>
            {t('retry')}
          </Button>
        }
      />
    );
  } else if (mounts.length === 0 && agentName) {
    body = <p className="text-muted-foreground text-sm">{t('emptyDescription')}</p>;
  } else if (mounts.length === 0) {
    body = (
      <EmptyState media={<EmptyArt icon={FoldersIcon} />} title={t('emptyTitle')} />
    );
  } else {
    body = (
      <div className={cn('space-y-3', reveal)}>
        <EditorList>
          {mounts.map((mount) => (
            <MountRow key={mount.path} driveId={driveId} agentName={agentName} mount={mount} />
          ))}
        </EditorList>
        {skippedLine}
      </div>
    );
  }

  const picker = driveId ? (
    <FolderPicker
      open={picking}
      onOpenChange={setPicking}
      driveId={driveId}
      agentName={agentName}
      mounted={new Set(plan.data?.mounts.map((m) => m.path))}
    />
  ) : null;
  if (ownRow) {
    return (
      <EditorSection
        title={tRow('files')}
        lead
        bare
        trailing={
          canMount && driveId ? (
            <Button variant="secondary" onClick={() => setPicking(true)}>
              <PlusIcon />
              {t('mount')}
            </Button>
          ) : drive.isLoading || root.isLoading ? (
            <SkeletonButton className="w-28" />
          ) : null
        }
      >
        <EditorList data-testid="drive-mounts">
          <li>{ownRow}</li>
          {driveId ? mounts.map((mount) => <MountRow key={mount.path} driveId={driveId} agentName={agentName} mount={mount} />) : null}
        </EditorList>
        {failed ? body : null}
        {skippedLine}
        {picker}
      </EditorSection>
    );
  }

  return (
    <CapabilityPageShell
      title={agentName ? t('agentTitle') : t('title')}
      description={agentName ? t('agentLead', { name: agentDisplayName(agentName) }) : t('projectLead')}
      action={
        <>
          {canMount && driveId ? (
            <Button variant="secondary" onClick={() => setPicking(true)}>
              <PlusIcon />
              {t('mount')}
            </Button>
          ) : null}
          {agentName ? null : <ManageButton href={(id) => uiRoutes().drive(id)} label={tDrive('openDrive')} />}
        </>
      }
    >
      <div data-testid="drive-mounts">{body}</div>
      {picker}
    </CapabilityPageShell>
  );
}

/** The level a mount gives: read only, or read and write. `manage` mounts read and write. */
const levelValue = (level: FolderLevel): 'read' | 'write' => (level === 'read' ? 'read' : 'write');

/** Who a mount is shared with: the agent, or everyone in the project. */
const principalOf = (agentName: string | undefined) =>
  agentName ? ({ principalType: 'agent', principalId: agentName } as const) : ({ principalType: 'project' } as const);

function MountRow({ driveId, agentName, mount }: { driveId: string; agentName?: string; mount: AgentMount }) {
  const t = useTranslations('agentMounts');
  const tDrive = useTranslations('drives');
  const share = useShareFolder();
  const unshare = useUnshareFolder();
  const access = useFolderAccess(driveId, mount.path, !!mount.grantId);
  const canChange = !!mount.grantId && access.data?.access === 'manage';
  const [confirming, setConfirming] = useState(false);
  const pending = share.isPending || unshare.isPending;

  const setLevel = async (level: FolderLevel) => {
    try {
      await share.mutateAsync({ driveId, path: mount.path, ...principalOf(agentName), level });
    } catch {
      errorToast(t('changeFailed'));
    }
  };
  const unmount = async () => {
    try {
      await unshare.mutateAsync({ driveId, grantId: mount.grantId! });
      setConfirming(false);
    } catch {
      errorToast(t('changeFailed'));
    }
  };

  const who = mount.via === 'agent' ? t('whoAgent') : t('whoProject');
  const segments = mount.path.split('/').filter(Boolean);
  const name = driveDisplayLabel(mount.path, tDrive) ?? segments.at(-1) ?? tDrive('allFiles');
  const parent = `/${segments.slice(0, -1).join('/')}`;
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      {/* The folder by name, where it sits in Files, and who it is shared through. The session path is for agents: in the tooltip. */}
      <span className="flex min-w-0 flex-1" title={t('sessionPath', { path: mount.mountPath })}>
        <SettingLabel
          icon={<FolderTile />}
          label={<span className="block truncate">{name}</span>}
          help={
            <span className="flex min-w-0 items-center gap-1.5">
              <FolderCrumbs path={parent} className="min-w-0" />
              <span aria-hidden>·</span>
              <span className="shrink-0 truncate">{who}</span>
            </span>
          }
        />
      </span>
      {canChange ? (
        <>
          <Select value={levelValue(mount.level)} onValueChange={(v) => void setLevel(v as FolderLevel)} disabled={pending}>
            <SelectTrigger className="w-36 shrink-0" aria-label={t('levelFor', { path: mount.path })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="read">{t('canView')}</SelectItem>
              <SelectItem value="write">{t('canEdit')}</SelectItem>
            </SelectContent>
          </Select>
          <Hint label={t('unmountLabel', { path: mount.path })}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('unmountLabel', { path: mount.path })}
              onClick={() => setConfirming(true)}
              disabled={pending}
            >
              <XIcon className="size-4" />
            </Button>
          </Hint>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t('unmountTitle', { path: mount.mountPath })}
            description={agentName ? t('unmountDescription', { agent: agentDisplayName(agentName) }) : t('unmountProjectDescription')}
            confirmLabel={t('unmount')}
            confirmVariant="destructive"
            isPending={unshare.isPending}
            onConfirm={() => void unmount()}
          />
        </>
      ) : (
        <span className="text-muted-foreground shrink-0 text-sm">{mount.readOnly ? t('canView') : t('canEdit')}</span>
      )}
    </li>
  );
}

/** Pick a folder in Files and the level, then mount it for the agent. */
function FolderPicker({
  open,
  onOpenChange,
  driveId,
  agentName,
  mounted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  driveId: string;
  agentName?: string;
  mounted: ReadonlySet<string>;
}) {
  const t = useTranslations('agentMounts');
  const tDrive = useTranslations('drives');
  const [path, setPath] = useState('/');
  const [level, setLevel] = useState<'read' | 'write'>('read');
  const folder = useDriveFolder(open ? driveId : null, path);
  const share = useShareFolder();
  // Personal folders under /Users are their owners' to share, never a mount to pick here.
  const dirs = (folder.data?.entries ?? []).filter(
    (e: DriveEntry) => e.type === 'dir' && !(path === '/' && /^\/?Users$/.test(e.path)),
  );
  const crumbs = path.split('/').filter(Boolean);

  const close = (next: boolean) => {
    if (share.isPending) return;
    if (!next) setPath('/');
    onOpenChange(next);
  };
  const mount = async () => {
    try {
      await share.mutateAsync({ driveId, path, ...principalOf(agentName), level });
      close(false);
    } catch {
      errorToast(t('changeFailed'));
    }
  };

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('pickerTitle')}</ModalTitle>
          <ModalDescription>{agentName ? t('pickerDescription', { agent: agentDisplayName(agentName) }) : t('pickerProjectDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-3">
          <nav aria-label={t('pickerPath')} className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
            <button type="button" className="text-muted-foreground hover:text-foreground rounded-md" onClick={() => setPath('/')}>
              {tDrive('allFiles')}
            </button>
            {crumbs.map((name, i) => (
              <span key={i} className="flex items-center gap-1">
                <CaretRightIcon aria-hidden className="text-muted-foreground size-3" />
                <button
                  type="button"
                  className={i === crumbs.length - 1 ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}
                  onClick={() => setPath(`/${crumbs.slice(0, i + 1).join('/')}`)}
                >
                  {driveDisplayLabel(`/${crumbs.slice(0, i + 1).join('/')}`, tDrive) ?? name}
                </button>
              </span>
            ))}
          </nav>
          <EditorSectionStyleProvider value="panel">
            <EditorList className="max-h-72 overflow-y-auto">
              {folder.isLoading ? (
                <li className="flex min-h-10 items-center px-4 py-2">
                  <Skeleton className="h-4 w-40 rounded-md" />
                </li>
              ) : folder.isError && !folder.data ? (
                <li>
                  <ErrorState size="sm" title={tDrive('loadError')} action={<Button variant="outline" onClick={() => void folder.refetch()}>{tDrive('retry')}</Button>} />
                </li>
              ) : dirs.length === 0 ? (
                <li className="text-muted-foreground px-4 py-3 text-sm">{t('pickerEmpty')}</li>
              ) : (
                dirs.map((entry: DriveEntry) => {
                  const next = entry.path.startsWith('/') ? entry.path : `/${entry.path}`;
                  const hint = path === '/' ? driveMountHint(next) : null;
                  return (
                    <li key={next}>
                      <button
                        type="button"
                        onClick={() => setPath(next)}
                        className="hover:bg-hover flex min-h-10 w-full items-center gap-2 px-4 py-2 text-left text-sm"
                      >
                        <FolderSimpleIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
                        <span className="text-foreground min-w-0 flex-1 truncate">{driveDisplayLabel(next, tDrive) ?? entry.name}</span>
                        {hint ? <span className="text-muted-foreground shrink-0 font-mono text-xs">{hint}</span> : null}
                        {mounted.has(next) ? <span className="text-muted-foreground text-xs">{t('alreadyMounted')}</span> : null}
                        <CaretRightIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                      </button>
                    </li>
                  );
                })
              )}
            </EditorList>
          </EditorSectionStyleProvider>
        </ModalBody>
        <ModalFooter className="flex items-center justify-between gap-2">
          <Select value={level} onValueChange={(v) => setLevel(v as 'read' | 'write')}>
            <SelectTrigger className="w-36 shrink-0" aria-label={t('levelFor', { path })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="read">{t('canView')}</SelectItem>
              <SelectItem value="write">{t('canEdit')}</SelectItem>
            </SelectContent>
          </Select>
          <Button onClick={() => void mount()} disabled={path === '/' || share.isPending} aria-busy={share.isPending}>
            {path === '/' ? t('pickerChoose') : t('pickerMount', { path: driveLocationLabel(path, tDrive) })}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
