/**
 * VersionsPage — the workspace's config versions (`page:versions`; Config
 * Volume Plan P5.2, web parity: packages/ui customize/sections/view/
 * config-versions-view). A sub-page of Workspace settings: its Details group
 * shows the Versions row while the workspace's `config_volume` flag is on
 * (`SettingsNavPage`).
 *
 * Every change to a config served from its config volume is a version, newest
 * first: its message, who made it, and when. A version opens a sheet with the
 * files it changed and, for a viewer with `project.file.write` (the leaf the
 * versions routes assert), Restore (the config goes back to this version) and
 * Revert (its changes are undone). Each write is one new version: every
 * version stays in the list. An agent's change that waits for a person is
 * listed above the history; a tap opens Review, where a person merges it
 * (Review is the one Merge surface, design.md §1 Confirmations).
 *
 * A workspace that keeps its config in git answers 409 `config_volume_off`:
 * the page says so instead of a list.
 */

import React, { useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError, PROJECT_ACTIONS, type ChangeRequest, type ConfigVersionEntry } from '@kortix/sdk';
import { useCans, useChangeRequests, useConfigVersion, useConfigVersions } from '@kortix/sdk/react';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { PageList } from '@/components/kortix/page-list';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useToast } from '@/components/kortix/toast-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { ArrowBendUpLeftIcon, ArrowCounterClockwiseIcon, GitPullRequestIcon } from '@/lib/icons';
import { shortRelative, spokenRelative } from '@/lib/session/session-list';
import { useTabStore } from '@/stores/tab-store';

interface PageTabLike {
  id: string;
  label: string;
}

interface VersionsPageProps {
  page: PageTabLike;
  projectId: string;
  /** Pushed as a sub-page of Workspace settings: Go back in the header. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

/** The write leaf of the config versions routes: Restore and Revert. */
const VERSION_ACTIONS = [PROJECT_ACTIONS.PROJECT_FILE_WRITE];

/**
 * A change an agent made that waits for a person (Config Volume Plan P4.4):
 * a change request whose `metadata.held_change` names why. `reason` is
 * `automerge` (the agent may not apply config on its own) or the code of the
 * check that held it, with that check's sentence in `detail`.
 */
interface HeldRecord {
  reason?: string;
  detail?: string | null;
  author?: { label?: string };
}

function heldRecord(cr: ChangeRequest): HeldRecord | null {
  const record = (cr.metadata as { held_change?: unknown } | null | undefined)?.held_change;
  return record && typeof record === 'object' ? (record as HeldRecord) : null;
}

const isVolumeOff = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'config_volume_off';
const firstLine = (text: string) => text.split('\n')[0]?.trim() ?? '';

type Action = 'restore' | 'revert';

export function VersionsPage({ page, projectId, onBack, onOpenDrawer }: VersionsPageProps) {
  const { t } = useLanguage();
  const toast = useToast();
  const { confirm, dialog } = useConfirmDialog();
  const versions = useConfigVersions(projectId, { limit: 20 });
  const held = useChangeRequests(projectId, 'open');
  const cans = useCans({ projectId }, VERSION_ACTIONS);
  const canWrite = cans[PROJECT_ACTIONS.PROJECT_FILE_WRITE]?.allowed === true;
  const sheetRef = useRef<BottomSheetModal>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  // The action a sheet row picked: it confirms after the sheet has closed, never two overlays at once.
  const picked = useRef<{ action: Action; versionId: string } | null>(null);

  const pages = versions.data?.pages ?? [];
  const head = pages[0]?.head ?? null;
  const rows = useMemo(() => pages.flatMap((p) => p.versions), [pages]);
  const waiting = (held.data?.change_requests ?? []).filter((cr: ChangeRequest) => heldRecord(cr) !== null);
  const now = Date.now();

  const heldReason = (record: HeldRecord) =>
    record.detail || (record.reason === 'automerge' ? t('versions.heldAutomerge', 'The agent may not apply config changes on its own.') : (record.reason ?? ''));

  const openVersion = (versionId: string) => {
    haptics.tap();
    setOpenId(versionId);
    sheetRef.current?.present();
  };

  const openReview = () => {
    haptics.tap();
    useTabStore.getState().navigateToPage('page:review');
  };

  const run = (action: Action, versionId: string) => {
    const done = (result: { status: 'applied'; noop: boolean } | { status: 'held'; message?: string }) => {
      if (result.status === 'held') {
        haptics.success();
        toast.info(t('versions.heldToast', 'Waiting for a person'), result.message ? { description: result.message } : undefined);
      } else if (result.noop) {
        toast.info(t('versions.noopToast', 'Nothing changed'));
      } else {
        haptics.success();
        toast.success(action === 'restore' ? t('versions.restoredToast', 'Version restored') : t('versions.revertedToast', 'Version reverted'));
      }
    };
    const failed = (error: Error) => {
      haptics.warning();
      toast.error(
        action === 'restore' ? t('versions.restoreFailed', 'Could not restore the version') : t('versions.revertFailed', 'Could not revert the version'),
        { description: error.message },
      );
    };
    if (action === 'restore') versions.restore.mutate({ version: versionId }, { onSuccess: done, onError: failed });
    else versions.revert.mutate({ versionId }, { onSuccess: done, onError: failed });
  };

  // The sheet has closed: the picked action asks before it writes.
  const onSheetDismiss = () => {
    setOpenId(null);
    const next = picked.current;
    picked.current = null;
    if (!next) return;
    const restore = next.action === 'restore';
    confirm({
      title: restore ? t('versions.restoreTitle', 'Restore this version?') : t('versions.revertTitle', 'Revert this version?'),
      description: restore
        ? t('versions.restoreDescription', 'The config goes back to this version, as one new version.')
        : t('versions.revertDescription', 'Its changes are undone on the current config, as one new version.'),
      confirmLabel: restore ? t('versions.restoreConfirm', 'Restore') : t('versions.revertConfirm', 'Revert'),
      onConfirm: () => run(next.action, next.versionId),
    });
  };

  const pick = (action: Action, versionId: string) => {
    haptics.tap();
    picked.current = { action, versionId };
    sheetRef.current?.dismiss();
  };

  const volumeOff = versions.isError && isVolumeOff(versions.error);

  return (
    <View className="flex-1 bg-background">
      <PageHeader title={t('versions.title', page.label)} onBack={onBack} onOpenDrawer={onBack ? undefined : onOpenDrawer} />
      <PageContent>
        <PageList
          isLoading={versions.isLoading}
          errorMessage={versions.isError && !volumeOff ? t('versions.loadFailed', 'Could not load versions') : null}
          onRetry={() => void versions.refetch()}
          emptyLabel={volumeOff ? t('versions.gitOnly', "This workspace keeps its config in git. Its history is the repository's commits.") : null}
          onRefresh={() => Promise.all([versions.refetch(), held.refetch()])}>
          {versions.isSuccess ? (
            <View className="gap-6 px-4 pt-1">
              {waiting.length ? (
                <SettingsGroup title={t('versions.heldTitle', 'Waiting for a person')}>
                  {waiting.map((cr) => {
                    const record = heldRecord(cr)!;
                    const reason = heldReason(record);
                    return (
                      <SettingsRow
                        key={cr.cr_id}
                        icon={GitPullRequestIcon}
                        label={cr.title}
                        description={record.author?.label ? `${record.author.label} · ${reason}` : reason}
                        value={`#${cr.number}`}
                        onPress={openReview}
                        accessibilityHint={t('versions.openReviewHint', 'Opens Review')}
                      />
                    );
                  })}
                </SettingsGroup>
              ) : null}

              <View>
                <SettingsGroup title={t('versions.historyTitle', 'All versions')}>
                  {rows.map((version) => (
                    <VersionRow key={version.id} version={version} current={version.id === head} now={now} onOpen={() => openVersion(version.id)} />
                  ))}
                </SettingsGroup>
                {versions.hasNextPage ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-3 self-center rounded-full"
                    disabled={versions.isFetchingNextPage}
                    onPress={() => {
                      haptics.tap();
                      void versions.fetchNextPage();
                    }}>
                    <Text>{t('versions.showMore', 'Show more')}</Text>
                  </Button>
                ) : null}
              </View>
            </View>
          ) : null}
        </PageList>
      </PageContent>

      <VersionSheet
        sheetRef={sheetRef}
        projectId={projectId}
        versionId={openId}
        current={openId !== null && openId === head}
        canWrite={canWrite}
        busy={versions.restore.isPending || versions.revert.isPending}
        onPick={pick}
        onDismiss={onSheetDismiss}
      />
      {dialog}
    </View>
  );
}

function VersionRow({ version, current, now, onOpen }: { version: ConfigVersionEntry; current: boolean; now: number; onOpen: () => void }) {
  const { t } = useLanguage();
  const at = Date.parse(version.created_at);
  const label = firstLine(version.message) || t('versions.noMessage', 'No message');
  return (
    <SettingsRow
      label={label}
      description={version.author.label}
      value={shortRelative(at, now)}
      labelAccessory={
        current ? (
          <Badge variant="secondary">
            <Text>{t('versions.current', 'Current')}</Text>
          </Badge>
        ) : undefined
      }
      onPress={onOpen}
      accessibilityLabel={`${label}, ${version.author.label}, ${spokenRelative(at, now)}`}
    />
  );
}

function VersionSheet({
  sheetRef,
  projectId,
  versionId,
  current,
  canWrite,
  busy,
  onPick,
  onDismiss,
}: {
  sheetRef: React.RefObject<BottomSheetModal | null>;
  projectId: string;
  versionId: string | null;
  current: boolean;
  canWrite: boolean;
  busy: boolean;
  onPick: (action: Action, versionId: string) => void;
  onDismiss: () => void;
}) {
  const { t, currentLanguage } = useLanguage();
  const insets = useSafeAreaInsets();
  const detail = useConfigVersion(projectId, versionId);
  const version = detail.data?.version;
  const title = version ? firstLine(version.message) || t('versions.noMessage', 'No message') : t('versions.title', 'Versions');
  const dateFormatter = React.useMemo(
    () => new Intl.DateTimeFormat(currentLanguage, { dateStyle: 'medium', timeStyle: 'short' }),
    [currentLanguage],
  );
  const when = version ? dateFormatter.format(new Date(version.created_at)) : null;
  const statusLabel = (status: string) =>
    status === 'added' ? t('versions.status.added', 'Added') : status === 'removed' ? t('versions.status.removed', 'Removed') : t('versions.status.changed', 'Changed');
  const canRestore = canWrite && !!version && !current;
  const canRevert = canWrite && !!version?.parent_id;

  return (
    <KortixBottomSheetModal ref={sheetRef} title={title} onDismiss={onDismiss}>
      <SheetScrollView>
        <View style={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: Math.max(insets.bottom, 16) + 8, gap: 18 }}>
          {version ? <Text variant="muted">{`${version.author.label} · ${when}`}</Text> : null}
          {detail.isLoading ? (
            <View className="items-center py-6">
              <KortixLoader size="small" />
            </View>
          ) : detail.isError ? (
            <View className="items-center gap-3 py-6">
              <Text variant="muted" className="text-center">
                {t('versions.detailFailed', 'Could not load this version')}
              </Text>
              <Button variant="secondary" size="sm" className="rounded-full" onPress={() => void detail.refetch()}>
                <Text>{t('common.retry', 'Try again')}</Text>
              </Button>
            </View>
          ) : (
            <SettingsGroup title={t('versions.filesChanged', 'Files changed')}>
              {(detail.data?.diff ?? []).map((file) => (
                <SettingsRow key={file.path} label={file.path} multiline value={statusLabel(file.status)} right={null} />
              ))}
            </SettingsGroup>
          )}
          {versionId && (canRestore || canRevert) ? (
            <SettingsGroup>
              {canRestore ? (
                <SettingsRow
                  icon={ArrowCounterClockwiseIcon}
                  label={t('versions.restoreVersion', 'Restore version')}
                  right={null}
                  disabled={busy}
                  onPress={() => onPick('restore', versionId)}
                />
              ) : null}
              {canRevert ? (
                <SettingsRow
                  icon={ArrowBendUpLeftIcon}
                  label={t('versions.revertVersion', 'Revert version')}
                  right={null}
                  disabled={busy}
                  onPress={() => onPick('revert', versionId)}
                />
              ) : null}
            </SettingsGroup>
          ) : null}
        </View>
      </SheetScrollView>
    </KortixBottomSheetModal>
  );
}
