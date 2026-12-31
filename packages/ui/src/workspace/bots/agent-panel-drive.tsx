'use client';

import { type ReactNode, useEffect, useRef } from 'react';

import { DriveActionRow } from '../../files/project/components/drive-toolbar';
import { getFileIcon } from '../../files/project/components/file-icon';
import { saveDriveFile, useProjectDrive } from '../../files/drives/use-drives';
import { PanelWidthButton, ViewerDownloadAction, ViewerPathPill } from '../../files/viewer/viewer-actions';
import { useTranslations } from '../../i18n';
import { sessionDriveMountPath } from '../../internal/files/session-drive-files';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { cn } from '../../lib/utils';
import { SkeletonText } from '../../primitives/skeleton';
import { useUiComponents } from '../../providers/ui-provider';
import { FilePreview } from '../../session/panel/easy/file-preview';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { ScopeToggle } from './agent-panel-toolbar';
import { BotFiles } from './bot-panel';
import { PanelEmpty } from './bot-panel-empty';
import { itemTab } from './bot-panel-tabs';

/** The Drive's action row, on the inset of every other section's toolbar (`PANEL_TOOLBAR`). */
const FRAME = 'flex min-h-0 flex-1 flex-col [&>*]:min-h-0 [&_[data-drive-actions]]:h-auto [&_[data-drive-actions]]:border-b-0 [&_[data-drive-actions]]:px-3 [&_[data-drive-actions]]:py-2.5';

/** The Agent's Drive folder, or the whole Drive. Folders open in place; a file opens in a tab. */
export function DrivePanel() {
  const t = useTranslations('bots.page.files');
  const tPanel = useTranslations('botPage.panel');
  const { projectId, bot, folder, open } = useAgentPanel();
  const { scope } = usePanelView('drive');
  const { DriveFolderView } = useUiComponents();
  const own = folder && bot.drive_path ? bot.drive_path : null;
  // The toolbar is a new one each time its folder changes or loads: the toggle takes the focus it had back.
  const focused = useRef(false);

  const toggle = own ? (
    <KeepFocus focused={focused}>
      <ScopeToggle section="drive" />
    </KeepFocus>
  ) : undefined;
  const line = (words: string) => (
    <div className={FRAME}>
      <DriveActionRow leading={toggle} />
      <PanelEmpty>{words}</PanelEmpty>
    </div>
  );

  const mine = own !== null && scope === 'agent';
  if (mine && bot.drive_enabled === false) return line(t('off', { name: bot.name }));
  if (!DriveFolderView) return bot.drive_path ? <BotFiles projectId={projectId} bot={bot} path={bot.drive_path} /> : null;
  return (
    <div className={FRAME}>
      <DriveFolderView
        projectId={projectId}
        path={mine ? own : '/'}
        label={mine ? bot.name : tPanel('driveRoot')}
        leading={toggle}
        missing={<PanelEmpty>{t('empty', { name: bot.name })}</PanelEmpty>}
        onOpenFile={(path) => open(itemTab({ kind: 'file', path, title: baseName(path) }))}
      />
    </div>
  );
}

function KeepFocus({ focused, children }: { focused: { current: boolean }; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused.current && document.activeElement === document.body) {
      box.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')?.focus();
    }
  }, [focused]);
  return (
    <div
      ref={box}
      className="shrink-0"
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={(event) => {
        if (event.relatedTarget) focused.current = false;
      }}
    >
      {children}
    </div>
  );
}

const baseName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;

/**
 * A Drive file in a tab. A session names its folders `/drives/<mount>/…`, which the file
 * preview resolves; `DrivePanel` opens Drive paths (`/Company/a.pdf`), which only the Drive reads.
 */
export function DriveFileTab({ projectId, path, title, onClose }: { projectId: string; path: string; title: string; onClose: () => void }) {
  const t = useTranslations('botPage.panel');
  const { DriveFileView } = useUiComponents();
  const mounted = sessionDriveMountPath(path) !== null;
  const drive = useProjectDrive(projectId, !mounted);
  if (mounted || !DriveFileView) return <FilePreview path={path} name={title} onClose={onClose} />;
  const driveId = drive.data?.driveId;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div data-viewer-bar="" className={cn(SESSION_BAR_CLASS, 'gap-1 px-2.5')}>
        <ViewerPathPill icon={getFileIcon(title, { className: 'size-4', variant: 'monochrome' })} path={path} fileName={title} />
        <ViewerDownloadAction download={driveId ? { path, fileName: title, run: (file, name) => saveDriveFile(driveId, file, name) } : undefined} />
        <PanelWidthButton isMobile={false} variant="ghost" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        <DriveFileView
          projectId={projectId}
          path={path}
          title={title}
          missing={<PanelEmpty>{t('driveFileMissing')}</PanelEmpty>}
          loading={<FileSkeleton />}
        />
      </div>
    </div>
  );
}

function FileSkeleton() {
  return (
    <div aria-busy className="flex flex-col gap-3 p-5">
      {['w-1/2', 'w-full', 'w-11/12', 'w-4/5'].map((width) => (
        <SkeletonText key={width} className="text-sm" barClassName={width} />
      ))}
    </div>
  );
}
