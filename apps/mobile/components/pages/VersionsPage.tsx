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

import React, { useCallback, useMemo, useRef, useState } from 'react';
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
import { SettingsGroup, SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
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

type VersionListItem =
  | { kind: 'header'; key: string; title: string; gap: boolean }
  | { kind: 'held'; key: string; cr: ChangeRequest; record: HeldRecord; index: number; count: number }
  | { kind: 'version'; key: string; version: ConfigVersionEntry; index: number; count: number };

const GROUP_TITLE_STYLE = { fontSize: 13, lineHeight: 18 } as const;
const versionListKey = (item: VersionListItem) => item.key;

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
  const waiting = useMemo(
    () => (held.data?.change_requests ?? []).filter((cr: ChangeRequest) => heldRecord(cr) !== null),
    [held.data?.change_requests],
  );
  const now = Date.now();

  const heldReason = useCallback(
    (record: HeldRecord) =>
      record.detail || (record.reason === 'automerge' ? t('versions.heldAutomerge', 'The agent may not apply config changes on its own.') : (record.reason ?? '')),
    [t],
  );

  const openVersion = useCallback((versionId: string) => {
    haptics.tap();
    setOpenId(versionId);
    sheetRef.current?.present();
  }, []);

  const openReview = useCallback(() => {
    haptics.tap();
    useTabStore.getState().navigateToPage('page:review');
  }, []);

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
  const listItems = useMemo<VersionListItem[]>(() => {
    if (!versions.isSuccess) return [];
    const items: VersionListItem[] = [];
    if (waiting.length > 0) {
      items.push({ kind: 'header', key: 'header:held', title: t('versions.heldTitle', 'Waiting for a person'), gap: false });
      waiting.forEach((cr, index) => {
        items.push({ kind: 'held', key: `held:${cr.cr_id}`, cr, record: heldRecord(cr)!, index, count: waiting.length });
      });
    }
    if (rows.length > 0) {
      items.push({
        kind: 'header',
        key: 'header:history',
        title: t('versions.historyTitle', 'All versions'),
        gap: waiting.length > 0,
      });
      rows.forEach((version, index) => {
        items.push({ kind: 'version', key: version.id, version, index, count: rows.length });
      });
    }
    return items;
  }, [rows, t, versions.isSuccess, waiting]);

  const renderListItem = useCallback(
    (item: VersionListItem) => {
      if (item.kind === 'header') {
        return (
          <View className={item.gap ? 'mt-6 px-4' : 'px-4'}>
            <Text
              variant="muted"
              className="mb-2 px-4 font-roobert-medium text-muted-foreground"
              style={GROUP_TITLE_STYLE}>
              {item.title}
            </Text>
          </View>
        );
      }
      if (item.kind === 'held') {
        const reason = heldReason(item.record);
        return (
          <View className="px-4">
            <SettingsGroupItem index={item.index} count={item.count}>
              <SettingsRow
                icon={GitPullRequestIcon}
                label={item.cr.title}
                description={item.record.author?.label ? `${item.record.author.label} · ${reason}` : reason}
                value={`#${item.cr.number}`}
                onPress={openReview}
                accessibilityHint={t('versions.openReviewHint', 'Opens Review')}
              />
            </SettingsGroupItem>
          </View>
        );
      }
      return (
        <View className="px-4">
          <SettingsGroupItem index={item.index} count={item.count}>
            <VersionRow
              version={item.version}
              current={item.version.id === head}
              now={now}
              onOpen={() => openVersion(item.version.id)}
            />
          </SettingsGroupItem>
        </View>
      );
    },
    [head, heldReason, now, openReview, openVersion, t],
  );

  return (
    <View className="flex-1 bg-background">
      <PageHeader title={t('versions.title', page.label)} onBack={onBack} onOpenDrawer={onBack ? undefined : onOpenDrawer} />
      <PageContent>
        <PageList<VersionListItem>
          isLoading={!!projectId && versions.isPending}
          errorMessage={versions.isError && !volumeOff ? t('versions.loadFailed', 'Could not load versions') : null}
          onRetry={() => void versions.refetch()}
          emptyLabel={volumeOff ? t('versions.gitOnly', "This workspace keeps its config in git. Its history is the repository's commits.") : null}
          onRefresh={() => Promise.all([versions.refetch(), held.refetch()])}
          header={<View className="h-1" />}
          data={listItems}
          keyExtractor={versionListKey}
          renderItem={renderListItem}
          footer={
            versions.isSuccess && versions.hasNextPage ? (
              <View className="px-4">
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
              </View>
            ) : undefined
          }
        />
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
  const relative = shortRelative(at, now);
  const spoken = spokenRelative(at, now);
  return (
    <SettingsRow
      label={label}
      description={version.author.label}
      value={relative || undefined}
      labelAccessory={
        current ? (
          <Badge variant="secondary">
            <Text>{t('versions.current', 'Current')}</Text>
          </Badge>
        ) : undefined
      }
      onPress={onOpen}
      accessibilityLabel={[label, version.author.label, spoken].filter(Boolean).join(', ')}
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
  const createdTs = version ? Date.parse(version.created_at) : Number.NaN;
  const when = Number.isFinite(createdTs) ? dateFormatter.format(new Date(createdTs)) : null;
  const statusLabel = (status: string) =>
    status === 'added' ? t('versions.status.added', 'Added') : status === 'removed' ? t('versions.status.removed', 'Removed') : t('versions.status.changed', 'Changed');
  const canRestore = canWrite && !!version && !current;
  const canRevert = canWrite && !!version?.parent_id;

  return (
    <KortixBottomSheetModal ref={sheetRef} title={title} onDismiss={onDismiss}>
      <SheetScrollView>
        <View style={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: Math.max(insets.bottom, 16) + 8, gap: 18 }}>
          {version ? (
            <Text variant="muted">{when ? `${version.author.label} · ${when}` : version.author.label}</Text>
          ) : null}
          {!!projectId && !!versionId && detail.isPending ? (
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
