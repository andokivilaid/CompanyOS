/**
 * InboxPage — what every session and automation reports to the caller, across
 * every workspace (KRTX-1742), at `/projects/[id]/inbox`: the bell at the top
 * right of project home. Look: apps/mobile/design.md §15.
 *
 *   header  Hamburger, "Inbox", then Mark all as read (while one is unread)
 *           and the one menu that filters, sorts and groups. iOS: the system
 *           menu; Android: `InboxFilterSheet`. A filter that is on puts a blue
 *           dot on the button.
 *   list    One row per session (`InboxRow`) in groups: Needs you, Updates.
 *           The rules are web's (`@kortix/shared/notification-inbox`). A filter
 *           reads older pages by itself until the list can be trusted.
 *   tap     Marks the item read and opens its session, or its project for an
 *           automation alert, through the push store's open: the path a push
 *           tap takes. A session of this project replaces this page with the
 *           view (useCoveringRoute); another project replaces this one. A
 *           picture opens its file in the viewer sheet over this page.
 */

import * as React from 'react';
import { View, type ListViewToken } from 'react-native';
import { useIsFocused } from 'expo-router';
import type { Artifact, InboxNotification } from '@kortix/sdk';
import { useNotificationInbox, useNotificationPages } from '@kortix/sdk/react';
import {
  groupInboxItems,
  inboxFilterCount,
  inboxFilterOptions,
  type InboxItem,
  inboxItems,
  matchesInboxFilters,
  MAX_AUTO_INBOX_PAGES,
  mergeInboxRows,
  needsOlderInboxPage,
  NO_INBOX_FILTERS,
  sortInboxItems,
} from '@kortix/shared/notification-inbox';

import { CountBadge } from '@/components/kortix/count-badge';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { NATIVE_MENU_AVAILABLE, NativeMenuButton, type NativeMenuAction, type NativeMenuItem, type SFSymbol } from '@/components/kortix/native-menu-button';
import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { PageList } from '@/components/kortix/page-list';
import { useToast } from '@/components/kortix/toast-provider';
import { InboxFilterSheet, type InboxFilterSheetRef } from '@/components/notifications/InboxFilterSheet';
import { InboxRow } from '@/components/notifications/InboxRow';
import { useCoveringRoute, useProjectDrawerOpen, useProjectRoute } from '@/components/session/ProjectRoutes';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuthContext } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { ChecksIcon, FunnelIcon } from '@/lib/icons';
import { NOTIFICATION_INBOX_LIMIT, inboxOpenTarget } from '@/lib/notifications/inbox';
import { facetNarrows, inboxFacets, pickInboxChoice, STATUS_LABEL, type InboxFacet, type InboxFacetKey, type InboxView } from '@/lib/notifications/inbox-menu';
import { createPreviewSlots } from '@/lib/projects/app-preview';
import { useArtifactViewerStore } from '@/stores/artifact-viewer-store';
import { useInboxViewStore } from '@/stores/inbox-view-store';
import { usePushStore } from '@/stores/push-store';

type Item = InboxItem<InboxNotification>;
type Entry = { type: 'heading'; key: string; label: string; count: number; waiting: boolean } | { type: 'item'; key: string; item: Item };

/** A row is on screen once a tenth of it shows for 250 ms: a fling loads no preview. */
const VIEWABILITY = { itemVisiblePercentThreshold: 10, minimumViewTime: 250 };
const entryKey = (entry: Entry) => entry.key;

const FACET_SYMBOL: Record<InboxFacetKey, SFSymbol> = {
  status: 'circle.dashed',
  types: 'square.grid.2x2',
  state: 'envelope.open',
  projects: 'briefcase',
  since: 'calendar',
  sort: 'arrow.up.arrow.down',
  group: 'rectangle.grid.1x2',
};

/** The iOS menu: a submenu per facet, the filters over the sort and group, Clear filters last. */
function menuItems(facets: InboxFacet[], view: InboxView, active: boolean, on: { view: (view: InboxView) => void; custom: () => void; clear: () => void }): NativeMenuItem[] {
  const submenu = (facet: InboxFacet) => ({
    type: 'submenu' as const,
    title: facet.summary ? `${facet.title}: ${facet.summary}` : facet.title,
    systemImage: FACET_SYMBOL[facet.key],
    items: facet.choices.map((choice): NativeMenuAction => {
      const custom = facet.key === 'since' && choice.value === 'custom';
      return {
        type: 'action',
        title: choice.count ? `${choice.label} (${choice.count})` : choice.label,
        checked: choice.checked,
        // The menu stays open while filters are picked; Custom hands over to the calendar sheet.
        keepOpen: facetNarrows(facet.key) && !custom,
        onPress: () => {
          haptics.selection();
          if (custom) on.custom();
          else on.view(pickInboxChoice(view, facet.key, choice.value));
        },
      };
    }),
  });
  return [
    { type: 'section', items: facets.filter((facet) => facetNarrows(facet.key)).map(submenu) },
    { type: 'section', items: facets.filter((facet) => !facetNarrows(facet.key)).map(submenu) },
    ...(active
      ? [{ type: 'section' as const, items: [{ type: 'action' as const, title: 'Clear filters', systemImage: 'xmark' as const, onPress: on.clear }] }]
      : []),
  ];
}

export function InboxPage() {
  const { openDrawer } = useProjectRoute();
  const isDrawerOpen = useProjectDrawerOpen();
  // Previews run and the inbox polls only while this page is in front.
  const focused = useIsFocused();
  // A session opened from the drawer or from a row replaces this page with the view.
  useCoveringRoute();
  const { user } = useAuthContext();
  const toast = useToast();
  const inbox = useNotificationInbox({ userId: user?.id, limit: NOTIFICATION_INBOX_LIMIT, poll: focused });
  const pages = useNotificationPages({ userId: user?.id });
  const view = useInboxViewStore((s) => s.view);
  const setView = useInboxViewStore((s) => s.setView);
  const { filters, order, group } = view;
  const filterSheet = React.useRef<InboxFilterSheetRef>(null);

  const rows = React.useMemo(() => mergeInboxRows(inbox.data?.notifications, pages.data?.pages), [inbox.data, pages.data]);
  // Re-computed when the inbox data updates (each 60 s poll keeps relative times current).
  const now = React.useMemo(() => Date.now(), [inbox.data]);
  const items = React.useMemo(() => inboxItems(rows), [rows]);
  const facets = React.useMemo(() => inboxFacets(view, inboxFilterOptions(items)), [items, view]);
  const matches = React.useMemo(() => items.filter((item) => matchesInboxFilters(item, filters)), [filters, items]);
  const entries = React.useMemo<Entry[]>(
    () =>
      groupInboxItems(sortInboxItems(matches, order), group).flatMap(({ key, name, items: held }) => {
        const label = key === 'needs_you' || key === 'updates' ? STATUS_LABEL[key] : name;
        return [
          ...(label ? [{ type: 'heading' as const, key: `heading:${key}`, label, count: held.length, waiting: key === 'needs_you' }] : []),
          ...held.map((item) => ({ type: 'item' as const, key: item.key, item })),
        ];
      }),
    [group, matches, order],
  );
  const active = inboxFilterCount(filters) > 0;

  // A filter over the first page alone would hide matches: read on until the list can be trusted.
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = pages;
  const wantsOlder =
    hasNextPage &&
    !isFetchNextPageError &&
    (pages.data?.pages.length ?? 0) < MAX_AUTO_INBOX_PAGES &&
    needsOlderInboxPage({ oldest: rows.at(-1), matches: matches.length, filters, order });
  React.useEffect(() => {
    if (wantsOlder && !isFetching) void fetchNextPage();
  }, [wantsOlder, isFetching, fetchNextPage]);
  const readingOlder = wantsOlder || pages.isFetchingNextPage;

  const inboxRef = React.useRef(inbox);
  inboxRef.current = inbox;
  // Fire and forget: a failed write leaves the rows unread, and opening a session marks them read too.
  const markItemRead = React.useCallback((item: Item) => {
    const unread = item.rows.filter((row) => !row.read).map((row) => row.id);
    if (unread.length > 0) inboxRef.current.markRead(unread).catch(() => {});
  }, []);
  const [markingAll, setMarkingAll] = React.useState(false);
  const markingAllRef = React.useRef(false);
  const markAllRead = () => {
    if (markingAllRef.current) return;
    markingAllRef.current = true;
    setMarkingAll(true);
    haptics.tap();
    inbox
      .markAllRead()
      .catch(() => toast.error('Unable to mark notifications as read. Try again.'))
      .finally(() => {
        markingAllRef.current = false;
        setMarkingAll(false);
      });
  };
  const openItem = React.useCallback(
    (item: Item) => {
      haptics.tap();
      markItemRead(item);
      const target = inboxOpenTarget(item.lead);
      if (target) usePushStore.getState().requestOpen(target.projectId, target.sessionId);
    },
    [markItemRead],
  );
  const openOutcome = React.useCallback(
    (item: Item, outcome: Artifact) => {
      haptics.tap();
      markItemRead(item);
      useArtifactViewerStore
        .getState()
        .open({ projectId: outcome.project_id, artifactId: outcome.artifact_id, title: outcome.title, anyProject: true });
    },
    [markItemRead],
  );
  // Held here, not in the row: a row that scrolls away and back stays open.
  const [spread, setSpread] = React.useState<ReadonlySet<string>>(() => new Set());
  const toggle = React.useCallback((key: string) => {
    haptics.selection();
    setSpread((held) => {
      const next = new Set(held);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const [slots] = React.useState(createPreviewSlots);
  const [visible, setVisible] = React.useState<ReadonlySet<string>>(() => new Set());
  // FlatList refuses a changed `onViewableItemsChanged`: keep one function.
  const onViewableItemsChanged = React.useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    setVisible(new Set(viewableItems.map((token) => token.key)));
  }).current;
  const [failed, setFailed] = React.useState<ReadonlySet<string>>(() => new Set());
  const onFail = React.useCallback((key: string) => setFailed((held) => (held.has(key) ? held : new Set(held).add(key))), []);
  const previews = React.useMemo(() => ({ failed, slots, onFail }), [failed, onFail, slots]);

  const refetch = inbox.refetch;
  const refresh = React.useCallback(() => {
    setFailed(new Set());
    return refetch();
  }, [refetch]);

  const clear = () => setView({ ...view, filters: NO_INBOX_FILTERS });
  const menuLabel = active ? 'Filter and sort, filters on' : 'Filter and sort';
  const loading = !inbox.data && !inbox.isError;
  // No match yet while older rows are on their way is not an empty list.
  const pending = loading || (entries.length === 0 && readingOlder);
  const footer = pending ? null : entries.length === 0 && active ? (
    <View className="items-center pt-4">
      <Button variant="secondary" size="lg" className="rounded-full" onPress={clear}>
        <Text>Clear filters</Text>
      </Button>
    </View>
  ) : hasNextPage && entries.length > 0 ? (
    <View className="items-center py-3">
      <Button variant="ghost" className="rounded-full" disabled={readingOlder} onPress={() => void fetchNextPage()}>
        <Text>{readingOlder ? 'Loading older' : 'Show older'}</Text>
      </Button>
    </View>
  ) : null;

  return (
    <View className="flex-1 bg-background">
      <PageHeader
        title="Inbox"
        onOpenDrawer={openDrawer}
        rightActions={
          <>
            {inbox.unreadCount > 0 ? (
              <Button
                variant="ghost"
                size={HEADER_BUTTON_SIZE}
                className="rounded-full"
                disabled={markingAll}
                onPress={markAllRead}
                accessibilityLabel="Mark all as read">
                <Icon as={ChecksIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
              </Button>
            ) : null}
            <View>
              {NATIVE_MENU_AVAILABLE ? (
                <NativeMenuButton
                  systemImage="line.3.horizontal.decrease"
                  accessibilityLabel={menuLabel}
                  items={menuItems(facets, view, active, { view: setView, custom: () => filterSheet.current?.open('custom'), clear })}
                />
              ) : (
                <Button
                  variant="ghost"
                  size={HEADER_BUTTON_SIZE}
                  className="rounded-full"
                  onPress={() => {
                    haptics.tap();
                    filterSheet.current?.open();
                  }}
                  accessibilityLabel={menuLabel}>
                  <Icon as={FunnelIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
                </Button>
              )}
              {active ? <View testID="inbox-filter-dot" pointerEvents="none" className="absolute right-2 top-2 size-2 rounded-full bg-kortix-blue" /> : null}
            </View>
          </>
        }
      />

      <PageContent>
        <PageList<Entry>
          // One loader at a time: none under the open drawer.
          isLoading={pending && !isDrawerOpen}
          errorMessage={inbox.isError && !inbox.data ? 'Unable to load your inbox.' : null}
          onRetry={() => void refetch()}
          onRefresh={refresh}
          emptyLabel={entries.length > 0 || pending ? null : active ? 'Nothing matches these filters' : 'Nothing here yet'}
          footer={footer}
          data={entries}
          keyExtractor={entryKey}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={VIEWABILITY}
          renderItem={(entry) =>
            entry.type === 'heading' ? (
              <View accessibilityRole="header" className="flex-row items-center gap-1.5 px-4 pb-1 pt-4">
                <Text variant="muted" numberOfLines={1} className="shrink">
                  {entry.label}
                </Text>
                <CountBadge count={entry.count} tone={entry.waiting ? 'waiting' : 'neutral'} />
              </View>
            ) : (
              <InboxRow
                item={entry.item}
                now={now}
                live={focused && visible.has(entry.key)}
                open={spread.has(entry.key)}
                previews={previews}
                onOpen={openItem}
                onToggle={toggle}
                onOpenOutcome={openOutcome}
              />
            )
          }
        />
      </PageContent>

      <InboxFilterSheet ref={filterSheet} view={view} facets={facets} active={active} onView={setView} onClear={clear} />
    </View>
  );
}
