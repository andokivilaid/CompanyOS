/**
 * ProjectActions — the ⋯ menu on a Workspaces page row (`/projects`).
 *
 * A bottom sheet lists the actions: Open workspace, and Archive workspace for a
 * viewer who holds `project.write` and `project.delete` (KRTX-1720): Archive
 * calls `DELETE /projects/:id`, which loads the project for write and then
 * asserts `project.delete` (not implied by `project.write`). One `useCans`
 * probe answers; the row stays hidden until it does.
 * Archive is destructive, so it confirms (`PendingConfirmDialog`: the native
 * alert on iOS, an AlertDialog on Android): "Archive “Name”?" · Cancel ·
 * Archive. The confirm opens after the sheet has finished closing, so two
 * overlays never stack. A failure shows in place of the question.
 *
 * One archive at a time: while one runs (the iOS alert has closed, so the
 * list is usable again), Archive on another row does nothing, and a result
 * only touches the confirm of the workspace it was for.
 */

import * as React from 'react';
import { View } from 'react-native';
import { PROJECT_ACTIONS } from '@kortix/sdk';
import { useCans } from '@kortix/sdk/react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArchiveIcon as Archive, FolderOpenIcon as FolderOpen } from '@/lib/icons';

import { Text } from '@/components/ui/text';
import { Avatar } from '@/components/kortix/avatar';
import { Sheet, useCloseThen, type SheetRef } from '@/components/kortix/sheet';
import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { useLanguage } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { useArchiveProject } from '@/lib/projects/hooks';
import type { KortixProject } from '@/lib/projects/projects-client';

/** The leaves `DELETE /projects/:id` (Archive) asserts. */
const ARCHIVE_ACTIONS = [PROJECT_ACTIONS.PROJECT_WRITE, PROJECT_ACTIONS.PROJECT_DELETE] as const;

export function ProjectActions({
  project,
  onOpenProject,
  onClose,
}: {
  /** The row whose menu is open; null when closed. */
  project: KortixProject | null;
  onOpenProject: (project: KortixProject) => void;
  /** Called once the sheet has closed. The parent clears `project`. */
  onClose: () => void;
}) {
  const sheetRef = React.useRef<SheetRef>(null);
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { t } = useLanguage();
  const archive = useArchiveProject();

  // Set before closing the sheet; taken once when the close animation ends.
  const { deferAfterClose, takeAfterClose } = useCloseThen<boolean>();
  const [confirmProject, setConfirmProject] = React.useState<KortixProject | null>(null);
  const [archiveFailed, setArchiveFailed] = React.useState(false);
  // The workspace whose archive request runs; null when none does.
  const archivingRef = React.useRef<string | null>(null);
  const confirmIdRef = React.useRef<string | null>(null);
  confirmIdRef.current = confirmProject?.project_id ?? null;

  React.useEffect(() => {
    if (project) sheetRef.current?.open();
  }, [project]);

  const handleSheetDismiss = React.useCallback(() => {
    const current = project;
    const archiveNext = takeAfterClose();
    onClose();
    if (current && archiveNext && !archivingRef.current) {
      setArchiveFailed(false);
      setConfirmProject(current);
    }
  }, [onClose, project]);

  const handleOpen = React.useCallback(() => {
    if (!project) return;
    haptics.tap();
    // Navigate now; waiting for the sheet to close would delay the push.
    sheetRef.current?.close();
    onOpenProject(project);
  }, [onOpenProject, project]);

  const handleArchive = React.useCallback(() => {
    if (archivingRef.current) return;
    haptics.warning();
    deferAfterClose(true);
    sheetRef.current?.close();
  }, []);

  const confirmArchive = React.useCallback(async () => {
    const target = confirmProject?.project_id;
    if (!target || archivingRef.current) return;
    archivingRef.current = target;
    haptics.medium();
    setArchiveFailed(false);
    try {
      await archive.mutateAsync(target);
      haptics.success();
      toast.success(t('workspace.archived', 'Workspace archived'));
      setConfirmProject((current) => (current?.project_id === target ? null : current));
    } catch {
      haptics.warning();
      if (confirmIdRef.current === target) setArchiveFailed(true);
    } finally {
      archivingRef.current = null;
    }
  }, [archive, confirmProject, toast, t]);

  // `account_id` lets the probe run on the first render, without a project read.
  const cans = useCans({ projectId: project?.project_id, accountId: project?.account_id }, ARCHIVE_ACTIONS);
  const canArchive = ARCHIVE_ACTIONS.every((action) => cans[action]?.allowed === true);

  return (
    <>
      <Sheet ref={sheetRef} enablePanDownToClose onDismiss={handleSheetDismiss}>
        {project ? (
          <View
            className="px-5 pt-1"
            style={{ gap: 16, paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
            <View className="flex-row items-center gap-3 px-1">
              <Avatar chalk fallbackText={project.name} size={40} emoji={project.icon} glyph={project.icon_glyph} />
              <Text variant="large" className="flex-1" numberOfLines={1}>
                {project.name}
              </Text>
            </View>
            <SettingsGroup>
              <SettingsRow icon={FolderOpen} label={t('workspace.open', 'Open workspace')} onPress={handleOpen} />
              {canArchive ? (
                <SettingsRow
                  icon={Archive}
                  label={t('workspace.archive', 'Archive workspace')}
                  destructive
                  right={null}
                  disabled={archive.isPending}
                  onPress={handleArchive}
                />
              ) : null}
            </SettingsGroup>
          </View>
        ) : null}
      </Sheet>

      <PendingConfirmDialog
        open={!!confirmProject}
        onOpenChange={(open) => {
          if (!open) setConfirmProject(null);
        }}
        pending={archive.isPending}
        title={t('workspace.archiveConfirm', { defaultValue: 'Archive “{{workspace}}”?', workspace: confirmProject?.name ?? '' })}
        description={archiveFailed ? t('workspace.archiveFailed', 'Unable to archive. Check your connection and try again.') : undefined}
        descriptionError={archiveFailed}
        confirmLabel={archive.isPending ? t('workspace.archiving', 'Archiving…') : t('workspace.archiveAction', 'Archive')}
        confirmVariant="destructive"
        onConfirm={confirmArchive}
      />
</>
  );
}
