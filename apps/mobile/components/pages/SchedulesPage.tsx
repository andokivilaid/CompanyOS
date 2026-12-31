/**
 * SchedulesPage — cron triggers (web parity: triggers-view, type='cron').
 * A schedule fires an agent with a prompt on a recurring cron or a one-off
 * instant. List + create sheet (preset / custom cron / run-once) + detail sheet
 * (fire now, pause, delete, edit prompt).
 *
 * Mobile branding: PageHeader + PageContent chrome, bottom sheets, design tokens.
 *
 * Each control follows the leaves its trigger route asserts (KRTX-1720), from
 * one `useCans` probe read through the SDK's `triggerControlsFrom` (the same
 * mapping web's Triggers and Agent pages use): + on project.write +
 * project.trigger.create, Fire now on project.trigger.fire, Pause/Resume and
 * every edit (prompt, agent, model) on project.write + project.trigger.update,
 * Delete on project.write + project.trigger.delete. An unresolved probe shows
 * none of them.
 */

import React, { memo, useCallback, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useIsFocused } from 'expo-router';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { TRIGGER_CONTROL_ACTIONS, triggerControlsFrom } from '@kortix/sdk';
import { useCans } from '@kortix/sdk/react';
import { CaretRightIcon as ChevronRight, PlusIcon, WarningIcon as TriangleAlert } from '@/lib/icons';
import { Text } from '@/components/ui/text';
import { Icon } from '@/components/ui/icon';
import { PageHeader } from '@/components/kortix/page-header';
import { PageContent } from '@/components/kortix/page-content';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { PageList, StatusDot } from '@/components/kortix/page-list';
import { THEME } from '@/lib/utils/theme';
import { useProjectTriggers } from '@/lib/projects/hooks';
import type { ProjectTrigger } from '@/lib/projects/projects-client';
import { describeCron, relativeTime } from '@/lib/projects/triggers-format';
import { haptics } from '@/lib/haptics';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { ScheduleCreateSheet, ScheduleDetailSheet } from '@/components/schedules/ScheduleSheets';

interface PageTabLike {
  id: string;
  label: string;
}

interface SchedulesPageProps {
  page: PageTabLike;
  projectId: string;
  /** Pushed as a sub-page of project Settings: Go back in place of the hamburger. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function SchedulesPage({
  page,
  projectId,
  onBack,
  onOpenDrawer,
}: SchedulesPageProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [search, setSearch] = useState('');
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const addSheetRef = React.useRef<BottomSheetModal>(null);
  const detailSheetRef = React.useRef<BottomSheetModal>(null);

  // Polls only while this page is on screen (and a trigger is active).
  const focused = useIsFocused();
  const { data, isPending, isError, error, refetch } = useProjectTriggers(projectId, { poll: focused });
  // Back on this page after another screen: a run may have fired meanwhile.
  const wasFocused = React.useRef(focused);
  React.useEffect(() => {
    if (focused && !wasFocused.current) void refetch();
    wasFocused.current = focused;
  }, [focused, refetch]);
  const controls = triggerControlsFrom(useCans({ projectId }, TRIGGER_CONTROL_ACTIONS));

  const bgColor = isDark ? THEME.dark.background : THEME.light.background;

  const forbidden = isError && /403|forbidden/i.test((error as Error)?.message ?? '');
  const all = useMemo(() => data?.triggers ?? [], [data]);
  const errors = data?.errors ?? [];
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? all.filter((t) => (t.name || t.slug).toLowerCase().includes(q)) : all;
  }, [all, search]);
  const selected = useMemo(() => all.find((t) => t.slug === selectedSlug) ?? null, [all, selectedSlug]);

  // iOS: search and New schedule sit at the bottom (`BottomSearchBar`); elsewhere
  // the search pill under the header and the header's `+`.
  const bottomSearch = usesBottomSearch();
  const bottomInset = useBottomSearchInset();
  const openCreate = controls.canCreate
    ? () => {
        haptics.tap();
        addSheetRef.current?.present();
      }
    : undefined;

  const openRow = useCallback((slug: string) => {
    haptics.tap();
    setSelectedSlug(slug);
    detailSheetRef.current?.present();
  }, []);

  const keyExtractor = useCallback((t: ProjectTrigger) => t.slug, []);
  const renderTriggerItem = useCallback(
    (t: ProjectTrigger, index: number) => (
      <View className="px-4">
        <SettingsGroupItem index={index} count={filtered.length}>
          <ScheduleRow trigger={t} onOpen={openRow} />
        </SettingsGroupItem>
      </View>
    ),
    [filtered.length, openRow],
  );

  const headerScroll = useCollapsibleHeaderScroll();
  const scrollY = headerScroll?.scrollY;
  const headerInset = headerScroll?.headerInset;
  const useCollapsible = Boolean(onOpenDrawer || onBack);
  const collapsibleTitle = page.label || 'Triggers';

  const parseErrorsBanner =
    errors.length > 0 ? (
      <View className="mx-4 mt-3 rounded-xl bg-kortix-orange/15 p-3">
        <View className="mb-1.5 flex-row items-center gap-2">
          <Icon as={TriangleAlert} size={15} className="text-kortix-orange" />
          <Text variant="small" className="leading-5 text-foreground">
            Some triggers could not be parsed
          </Text>
        </View>
        {errors.map((e) => (
          <Text key={e.slug + e.path} variant="muted" className="mt-0.5">
            {e.path} — {e.error}
          </Text>
        ))}
      </View>
    ) : null;

  const list = (
    <PageList<ProjectTrigger>
      isLoading={!!projectId && isPending}
      errorMessage={!forbidden && isError && all.length === 0 ? ((error as Error)?.message ?? 'Unable to load triggers') : null}
      onRetry={() => void refetch()}
      onRefresh={() => refetch()}
      emptyLabel={
        forbidden
          ? "You don't have access to this workspace's triggers"
          : filtered.length === 0
            ? all.length === 0
              ? 'No triggers yet'
              : 'No matching triggers'
            : null
      }
      // Settings rows in a group (Jay, 2026-09-22), the Agents list's
      // layout; virtualised, one `SettingsGroupItem` per row (COR-155).
      header={
        useCollapsible ? (
          <>
            <CollapsibleLargeTitle title={collapsibleTitle} scrollY={scrollY} />
            {parseErrorsBanner}
            {bottomSearch ? null : (
              <SearchListHeader value={search} onChangeText={setSearch} placeholder="Search triggers" />
            )}
            <View className="h-1" />
          </>
        ) : (
          <View className="h-1" />
        )
      }
      scrollY={useCollapsible ? scrollY : undefined}
      topInset={useCollapsible ? headerInset : undefined}
      bottomInset={bottomSearch ? bottomInset : undefined}
      data={filtered}
      keyExtractor={keyExtractor}
      renderItem={renderTriggerItem}
    />
  );

  return (
    <View style={{ flex: 1, backgroundColor: bgColor }}>
      {useCollapsible ? (
        <>
          <CollapsibleLargeHeader
            title={collapsibleTitle}
            scrollY={scrollY}
            onBack={onBack}
            onOpenDrawer={onBack ? undefined : onOpenDrawer}
            onAdd={bottomSearch ? undefined : openCreate}
            addLabel="New schedule"
          />
          {list}
        </>
      ) : (
        <>
          <PageHeader
            title={page.label}
            onBack={onBack}
            onOpenDrawer={onBack ? undefined : onOpenDrawer}
            onAdd={bottomSearch ? undefined : openCreate}
            addLabel="New schedule"
          />

          <PageContent>
            {parseErrorsBanner}

            {bottomSearch ? null : <SearchListHeader value={search} onChangeText={setSearch} placeholder="Search triggers" />}

            {list}
          </PageContent>
        </>
      )}

      <BottomSearchBar
        value={search}
        onChangeText={setSearch}
        placeholder="Search triggers"
        // The bar's own haptic stands in for `openCreate`'s.
        action={openCreate ? { label: 'New schedule', icon: PlusIcon, onPress: () => addSheetRef.current?.present() } : undefined}
        background={bgColor}
      />

      <KortixBottomSheetModal
        ref={addSheetRef}
        enableDynamicSizing={false}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore"
      >
        <ScheduleCreateSheet projectId={projectId} onClose={() => addSheetRef.current?.dismiss()} isDark={isDark} />
      </KortixBottomSheetModal>

      <KortixBottomSheetModal
        ref={detailSheetRef}
        enableDynamicSizing={false}
        onDismiss={() => setSelectedSlug(null)}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore"
      >
        {selected ? (
          <ScheduleDetailSheet
            projectId={projectId}
            trigger={selected}
            controls={controls}
            onClose={() => detailSheetRef.current?.dismiss()}
            isDark={isDark}
          />
        ) : (
          <View style={{ height: 1 }} />
        )}
      </KortixBottomSheetModal>
    </View>
  );
}

const TRIGGER_KIND_LABEL: Record<ProjectTrigger['type'], string> = {
  cron: 'Schedule',
  webhook: 'Webhook',
  event: 'Event',
  app: 'App',
  change_request: 'Review',
  log: 'Log',
  monitor: 'Monitor',
};

function triggerKindLabel(trigger: ProjectTrigger): string {
  if (trigger.type === 'cron' && trigger.run_at) return 'One-off';
  return TRIGGER_KIND_LABEL[trigger.type] ?? trigger.type;
}

function triggerDetailLine(trigger: ProjectTrigger): string {
  const lead =
    trigger.type === 'cron'
      ? trigger.run_at
        ? 'One-off'
        : describeCron(trigger.cron)
      : trigger.type === 'event'
        ? [trigger.event?.connector, trigger.event?.type].filter(Boolean).join(' ') || 'Event'
        : trigger.type === 'app' && trigger.app
          ? trigger.app
          : triggerKindLabel(trigger);
  return `${lead} · ${relativeTime(trigger.last_fired_at)} · ${trigger.agent || 'default'}`;
}

const ScheduleRow = memo(function ScheduleRow({
  trigger,
  onOpen,
}: {
  trigger: ProjectTrigger;
  onOpen: (slug: string) => void;
}) {
  const handlePress = useCallback(() => onOpen(trigger.slug), [onOpen, trigger.slug]);
  const label =
    trigger.name || (trigger.type === 'cron' ? describeCron(trigger.cron) : trigger.slug);
  return (
    <SettingsRow
      label={label}
      description={triggerDetailLine(trigger)}
      value={triggerKindLabel(trigger)}
      onPress={handlePress}
      right={
        <View className="flex-row items-center gap-3">
          <StatusDot on={!!trigger.enabled} label={trigger.enabled ? 'Active' : 'Paused'} />
          <Icon as={ChevronRight} size={16} className="text-muted-foreground" />
        </View>
      }
    />
  );
});
