/**
 * NeedsYouPage — what waits on the caller in this project (`kortix_bot`), at
 * `/projects/[id]/needs-you`: the tray at the top right of project home
 * (`NeedsYouButton`). Web's Needs you list (packages/ui bot-needs-you-section)
 * on the Notifications page's layout (`InboxPage`, design.md §15).
 *
 *   header  `PageHeader` with the hamburger and "Needs you".
 *   list    One `SettingsGroup` in web's kind order, newest first inside a
 *           kind (`sortNeedsYou`): mark · title · "kind · time". Then
 *           "Resolved today", titled, in muted ink. Pull to refresh.
 *   tap     Where the item is answered (`needsYouTarget`): a session through
 *           the push store's open (the Notifications row's path), a Bot's
 *           chat through `openBotChat`, Review or Goals through the tab store.
 *           The view replaces this page (useCoveringRoute).
 *   counts  The feed reads again each time this page comes on screen; home's
 *           button reads again when home does (`NeedsYouButton`).
 */

import * as React from 'react';
import { FlatList, View, type ListRenderItem } from 'react-native';
import { StackActions, useIsFocused, useNavigation } from 'expo-router/react-navigation';
import { openRoutes } from '@/lib/session/project-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import type { Bot, NeedsYouItem } from '@kortix/sdk';
import { useBots, useFeatureFlag, useNeedsYou } from '@kortix/sdk/react';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PageHeader } from '@/components/kortix/page-header';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import {
  PROJECT_HOME_ROUTE,
  useCoveringRoute,
  useProjectDrawerOpen,
  useProjectRoute,
} from '@/components/session/ProjectRoutes';
import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { needsYouTarget } from '@/lib/bots/bot-rows';
import { needsYouKindKey, needsYouMarkSlug, sortNeedsYou } from '@/lib/bots/needs-you-list';
import { haptics } from '@/lib/haptics';
import { shortRelative, spokenRelative } from '@/lib/session/session-list';
import { usePushStore } from '@/stores/push-store';
import { useTabStore } from '@/stores/tab-store';

const EMPTY_NEEDS_YOU: NeedsYouItem[] = [];
const GROUP_TITLE_STYLE = { fontSize: 13, lineHeight: 18 } as const;

type NeedsYouListRow =
  | { key: string; kind: 'item'; item: NeedsYouItem; index: number; count: number }
  | { key: 'empty-open'; kind: 'empty-open' }
  | { key: 'partial'; kind: 'partial' }
  | { key: 'resolved-header'; kind: 'resolved-header' }
  | { key: string; kind: 'resolved'; item: NeedsYouItem; index: number; count: number };

const listRowKey = (row: NeedsYouListRow) => row.key;

export function NeedsYouPage() {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { projectId, openDrawer, openBotChat } = useProjectRoute();
  const isDrawerOpen = useProjectDrawerOpen();
  // A session opened from a row or the drawer replaces this page with the view.
  useCoveringRoute();
  const isFocused = useIsFocused();
  const v2UxFlag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const legacyBotsFlag = useFeatureFlag(projectId, 'kortix_bot');
  const botsOn = v2UxFlag.enabled || legacyBotsFlag.enabled;
  const botsFlagLoading = !botsOn && (v2UxFlag.isLoading || legacyBotsFlag.isLoading);

  const leavingRef = React.useRef(false);
  React.useEffect(() => {
    if (botsOn || botsFlagLoading || !isFocused || leavingRef.current) return;
    leavingRef.current = true;
    const state = navigation.getState?.();
    const routes = state && openRoutes(state);
    if (routes && routes.length > 1) navigation.goBack();
    else navigation.dispatch(StackActions.replace(PROJECT_HOME_ROUTE));
  }, [botsOn, botsFlagLoading, isFocused, navigation]);

  const feed = useNeedsYou(botsOn ? projectId : null, { poll: isFocused });
  const bots = useBots(botsOn ? projectId : null, { poll: isFocused }).data;

  // `refetch` is stable; the query object is new on every render.
  const refetch = feed.refetch;
  React.useEffect(() => {
    if (isFocused && botsOn) void refetch();
  }, [isFocused, botsOn, refetch]);

  const [refreshing, setRefreshing] = React.useState(false);
  const onRefresh = React.useCallback(async () => {
    if (!botsOn) return;
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  }, [botsOn, refetch]);

  /** Stable row opener; avoids per-row closures on every render. */
  const handleOpenItem = React.useCallback(
    (item: NeedsYouItem) => {
      const target = needsYouTarget(item.href);
      if (!target) return;
      if (target.kind === 'session') {
        haptics.tap();
        usePushStore.getState().requestOpen(projectId, target.sessionId);
        return;
      }
      if (target.kind === 'review') {
        haptics.tap();
        useTabStore.getState().navigateToPage('page:review');
        return;
      }
      if (target.kind === 'goal') {
        haptics.tap();
        useTabStore.getState().navigateToPage('page:goals');
        return;
      }
      const bot = bots?.find((candidate) => candidate.bot_id === target.botId);
      if (bot) openBotChat(bot);
    },
    [projectId, bots, openBotChat],
  );

  const data = feed.data;
  const items = React.useMemo(() => sortNeedsYou(data?.items), [data?.items]);
  const resolved = React.useMemo(() => data?.resolved_today ?? EMPTY_NEEDS_YOU, [data?.resolved_today]);
  const partial = (data?.failed_sources ?? []).length > 0;
  // Re-computed when feed data updates (each 15 s poll keeps relative times current).
  const now = React.useMemo(() => Date.now(), [data]);

  const refreshControl = React.useMemo(
    () => <AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />,
    [refreshing, onRefresh],
  );

  const listRows = React.useMemo<NeedsYouListRow[]>(() => {
    if (!data || (items.length === 0 && resolved.length === 0)) return [];
    const rows: NeedsYouListRow[] = [];
    if (items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        rows.push({ key: `item:${items[i].id}`, kind: 'item', item: items[i], index: i, count: items.length });
      }
    } else {
      rows.push({ key: 'empty-open', kind: 'empty-open' });
    }
    if (partial) rows.push({ key: 'partial', kind: 'partial' });
    if (resolved.length > 0) {
      rows.push({ key: 'resolved-header', kind: 'resolved-header' });
      for (let i = 0; i < resolved.length; i++) {
        rows.push({
          key: `resolved:${resolved[i].id}`,
          kind: 'resolved',
          item: resolved[i],
          index: i,
          count: resolved.length,
        });
      }
    }
    return rows;
  }, [data, items, resolved, partial]);

  const renderItem = React.useCallback<ListRenderItem<NeedsYouListRow>>(
    ({ item: row }) => {
      if (row.kind === 'empty-open') {
        return (
          <Text variant="muted" className="px-4 text-center">
            {t('bots.needsYou.empty')}
          </Text>
        );
      }
      if (row.kind === 'partial') {
        return (
          <Text variant="muted" className="mt-6 px-4 text-center">
            {t('bots.needsYou.partial')}
          </Text>
        );
      }
      if (row.kind === 'resolved-header') {
        return (
          <Text
            variant="muted"
            className="mb-2 mt-6 px-8 font-roobert-medium text-muted-foreground"
            style={GROUP_TITLE_STYLE}>
            {t('bots.needsYou.resolvedToday')}
          </Text>
        );
      }
      const isResolved = row.kind === 'resolved';
      return (
        <View className="px-4">
          <SettingsGroupItem index={row.index} count={row.count}>
            <NeedsYouRow
              item={row.item}
              bots={bots}
              at={isResolved ? (row.item.resolved_at ?? row.item.created_at) : row.item.created_at}
              now={now}
              muted={isResolved}
              onOpen={handleOpenItem}
            />
          </SettingsGroupItem>
        </View>
      );
    },
    [bots, now, handleOpenItem, t],
  );

  const emptyState = (
    <View className="flex-1 items-center justify-center gap-3 px-8">
      {data ? (
        <>
          <Text variant="muted" className="text-center">
            {t('bots.needsYou.empty')}
          </Text>
          {partial ? (
            <Text variant="muted" className="px-4 text-center">
              {t('bots.needsYou.partial')}
            </Text>
          ) : null}
        </>
      ) : feed.isError ? (
        <>
          <Text variant="muted" className="text-center">
            {t('bots.needsYou.loadFailed')}
          </Text>
          <Button variant="secondary" size="sm" className="rounded-full" onPress={() => void refetch()}>
            <Text>{t('bots.needsYou.tryAgain')}</Text>
          </Button>
        </>
      ) : isDrawerOpen ? null : (
        // One loader at a time: none under the open drawer.
        <KortixLoader />
      )}
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      <PageHeader title={t('bots.needsYou.title')} onOpenDrawer={openDrawer} />
      <FlatList
        className="flex-1"
        data={listRows}
        keyExtractor={listRowKey}
        renderItem={renderItem}
        ListEmptyComponent={emptyState}
        contentContainerStyle={{
          flexGrow: listRows.length === 0 ? 1 : undefined,
          paddingTop: 4,
          paddingBottom: insets.bottom + 28,
        }}
        showsVerticalScrollIndicator={false}
        windowSize={5}
        maxToRenderPerBatch={8}
        initialNumToRender={12}
        updateCellsBatchingPeriod={50}
        refreshControl={refreshControl}
      />
    </View>
  );
}

const NeedsYouRow = React.memo(function NeedsYouRow({
  item,
  bots,
  at,
  now,
  muted = false,
  onOpen,
}: {
  item: NeedsYouItem;
  bots: readonly Bot[] | undefined;
  /** The time the row shows: created for an open item, resolved for a resolved one. */
  at: string;
  now: number;
  muted?: boolean;
  onOpen: (item: NeedsYouItem) => void;
}) {
  const { t } = useTranslation();
  const kind = t(needsYouKindKey(item.kind));
  const ms = Date.parse(at);
  const time = Number.isFinite(ms) ? shortRelative(ms, now) : '';
  const target = needsYouTarget(item.href);
  const tappable =
    target !== null &&
    (target.kind !== 'bot' || Boolean(bots?.some((candidate) => candidate.bot_id === target.botId)));
  const handlePress = React.useCallback(() => onOpen(item), [onOpen, item]);
  const slug = needsYouMarkSlug(item, bots);
  const leading = React.useMemo(() => <AgentPixelMark slug={slug} />, [slug]);
  return (
    <SettingsRow
      leading={leading}
      label={item.title}
      labelClassName={muted ? 'text-muted-foreground' : undefined}
      description={kind}
      value={time || undefined}
      right={null}
      onPress={tappable ? handlePress : undefined}
      accessibilityLabel={t('bots.needsYou.rowLabel', {
        kind,
        title: item.title,
        time: Number.isFinite(ms) ? spokenRelative(ms, now) : '',
      })}
    />
  );
});
