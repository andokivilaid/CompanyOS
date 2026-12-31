/**
 * ReviewPage — the project's review inbox (web parity: /projects/<id>/review).
 *
 * One queue of everything that waits for a person: Change Requests, connector
 * calls that need approval, agent outputs, decisions and batches. Three
 * segments, as on web: Needs you, Waiting, Done. A row opens
 * `ReviewDetailSheet`, which holds the verdicts.
 *
 * Mobile leaves out web's bulk select, keyboard layer and per-session grouping.
 *
 * Review is the one page for changes (Jay, 2026-09-21). The separate Changes
 * page has no entry point: a change request is a review item, the header's
 * `+` opens one (`OpenCRSheet`), and the header's history button opens the
 * project's versions (branches) in a sheet.
 *
 * The segment switcher is the floating capsule (`FloatingTabCapsule`:
 * icon over label, a sliding thumb), pinned at the bottom over a fade of the
 * page — the same bar as the switcher sheet's Account · Projects (Jay, 2026-09-24). No counts on
 * the tabs. Three tabs fill the capsule's width on a 360pt phone, so the `+`
 * lives in the header. The list is one `SettingsGroup` of `SettingsRow`s, the
 * app's list (Jay, 2026-09-23).
 *
 * The `+` shows only for a viewer who holds project.write + project.gitops.push,
 * the leaves `POST /change-requests` asserts (KRTX-1720), from one `useCans`
 * probe. `ReviewDetailSheet` gates each verdict on the same probe.
 */
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import * as React from 'react';
import { FlatList, View, type FlatListProps, type ListRenderItem } from 'react-native';
import { useIsFocused } from 'expo-router/react-navigation';
import { createAnimatedComponent } from 'react-native-reanimated';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetFlatList } from '@/components/kortix/sheet-parts';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useCans, useFeatureFlag } from '@kortix/sdk/react';
import { isSuggestionReviewStale, reviewVerdictAllowed, type ReviewVerdict } from '@kortix/sdk';
import { useColorScheme } from 'nativewind';
import {
  REVIEW_CONTROL_ACTIONS,
  changeRequestControlsFrom,
  reviewSegmentForStatus,
  type ReviewItem,
  type ReviewSegment,
} from '@kortix/sdk';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { FloatingTabCapsule, type FloatingTabItem } from '@/components/navigation/FloatingTabBar';
import { FLOATING_BAR_HEIGHT } from '@/components/navigation/tab-bar-layout';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { OpenCRSheet } from '@/components/review/OpenCRSheet';
import { shortRef } from '@/lib/review/review-detail';
import { ReviewDetailSheet, type ReviewDetailSheetRef } from '@/components/review/ReviewDetailSheet';
import { ReviewSwipeDeck } from '@/components/review/ReviewSwipeDeck';
import { REVIEW_KIND_ICONS } from '@/components/review/review-icons';
import { RiskSignal } from '@/components/review/RiskSignal';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  BellIcon,
  CardsThreeIcon,
  CheckCircleIcon,
  ClockCounterClockwiseIcon,
  ClockIcon,
  ListIcon,
} from '@/lib/icons';
import { useProjectBranches, useProjectSessions } from '@/lib/projects/hooks';
import type { ProjectBranch } from '@/lib/projects/projects-client';
import { relativeTime } from '@/lib/projects/triggers-format';
import {
  REVIEW_SEGMENTS,
  formatReviewAge,
  reviewItemTone,
  reviewVerdictError,
  reviewVerdictToast,
  type ReviewTone,
} from '@/lib/review/review-meta';
import { planReviewVerdict, type ReviewedAccept } from '@/lib/review/review-verdict';
import { reviewVerdictErrorText } from '@/lib/review/merge-error';
import { riskLevelKey, riskReasonLine } from '@/lib/review/review-risk';
import { reviewKeys, useReviewItems, useReviewVerdict } from '@/lib/review/use-review';
import { THEME } from '@/lib/utils/theme';
import { sessionDisplayTitle } from '@/lib/session/session-list';
import type { PageTab } from '@/stores/tab-store';

const SEGMENT_ICONS: Record<ReviewSegment, typeof BellIcon> = {
  needs_you: BellIcon,
  waiting: ClockIcon,
  done: CheckCircleIcon,
};

/** The pinned tab bar: the root tab bar's capsule, one tab per segment, no counts. */
const SEGMENT_TABS: FloatingTabItem[] = REVIEW_SEGMENTS.map(({ key, label }) => ({
  key,
  label,
  icon: <Icon as={SEGMENT_ICONS[key]} size={20} className="text-foreground" />,
}));

interface ReviewPageProps {
  page: PageTab;
  projectId: string;
  onOpenSession: (sessionId: string) => void;
  onOpenDrawer?: () => void;
}

const EMPTY_TITLE: Record<ReviewSegment, string> = {
  needs_you: 'Nothing needs you',
  waiting: 'Nothing is waiting',
  done: 'Nothing reviewed yet',
};

const SEGMENTS_LAYER = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 10, elevation: 10 } as const;
const VERSIONS_SNAP_POINTS = ['65%'];
const EMPTY_REVIEW_ITEMS: ReviewItem[] = [];
const EMPTY_BRANCHES: ProjectBranch[] = [];
const reviewItemKey = (item: ReviewItem) => item.id;
const branchKey = (branch: ProjectBranch) => branch.name;

const AnimatedReviewFlatList = (
  typeof createAnimatedComponent === 'function'
    ? createAnimatedComponent(FlatList) ?? FlatList
    : FlatList
) as unknown as React.ComponentType<FlatListProps<ReviewItem>>;

const VersionBranchRow = React.memo(function VersionBranchRow({
  branch,
  index,
  count,
}: {
  branch: ProjectBranch;
  index: number;
  count: number;
}) {
  const delta = branch.is_default
    ? ''
    : [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : '']
        .filter(Boolean)
        .join(' ');
  return (
    <View className="px-4">
      <SettingsGroupItem index={index} count={count}>
        <SettingsRow
          label={shortRef(branch.name)}
          labelClassName="font-semibold"
          description={
            (branch.subject || 'No commits') +
            (branch.committed_at ? ` · ${relativeTime(branch.committed_at)}` : '')
          }
          value={delta || undefined}
          checked={branch.is_default}
        />
      </SettingsGroupItem>
    </View>
  );
});

const ReviewListRow = React.memo(function ReviewListRow({
  item,
  toneColor,
  onOpen,
}: {
  item: ReviewItem;
  toneColor: (tone: ReviewTone) => string;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const handlePress = React.useCallback(() => onOpen(item.id), [onOpen, item.id]);
  const meta = [item.agent, formatReviewAge(item.createdAt)].filter(Boolean).join(' · ');
  // A change leads with its risk (signal bars) and says why it is not low
  // risk, in place of its summary.
  const reason = riskReasonLine(item);
  const lead = reason ? t(reason.key, reason.values) : item.summary;
  const color = toneColor(reviewItemTone(item.kind, item.status));
  const { risk } = item;
  const pending = item.status === 'needs_you';
  const leading = React.useMemo(
    () =>
      item.kind === 'change' ? (
        <RiskSignal risk={risk} pending={pending} accessibilityLabel={t(riskLevelKey(risk))} />
      ) : (
        <Icon as={REVIEW_KIND_ICONS[item.kind]} size={20} color={color} />
      ),
    [item.kind, risk, pending, color, t],
  );
  return (
    <SettingsRow
      leading={leading}
      label={item.title}
      description={lead ? `${lead} · ${meta}` : meta}
      onPress={handlePress}
    />
  );
});

export function ReviewPage({
  page,
  projectId,
  onOpenSession,
  onOpenDrawer,
}: ReviewPageProps) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const sheetRef = React.useRef<ReviewDetailSheetRef>(null);
  const createSheetRef = React.useRef<BottomSheetModal>(null);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const isFocused = useIsFocused();
  const versionsSheetRef = React.useRef<BottomSheetModal>(null);
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const contentInset = usePinnedBarInset(FLOATING_BAR_HEIGHT);
  const [segment, setSegment] = React.useState<ReviewSegment>('needs_you');
  // The project's branches load when the versions sheet first opens.
  const [versionsOpened, setVersionsOpened] = React.useState(false);
  const branchesQuery = useProjectBranches(projectId, versionsOpened);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const cans = useCans({ projectId }, REVIEW_CONTROL_ACTIONS);
  const canOpenChange = changeRequestControlsFrom(cans).canOpen;
  // Behind `review_swipe`: Needs you opens on the swipe deck (one card at a
  // time) and the header button switches to the list. Off, it is the list.
  // Waiting and Done hold nothing to decide.
  const deckEnabled = useFeatureFlag(projectId, 'review_swipe').enabled;
  const [choice, setView] = React.useState<'cards' | 'list' | null>(null);
  const view = choice ?? (deckEnabled ? 'cards' : 'list');
  const cards = deckEnabled && view === 'cards' && segment === 'needs_you';
  const verdictMutation = useReviewVerdict(projectId, {
    onSuccess: (input) => {
      haptics.success();
      toast.success(reviewVerdictToast(input.kind, input.verdict, input.number));
    },
    onError: (failure, input) => {
      haptics.warning();
      // A stale suggestion asks for a second look; a merge says why in one
      // sentence, and that nothing was merged.
      toast.error(
        isSuggestionReviewStale(failure)
          ? reviewVerdictError(failure)
          : reviewVerdictErrorText(t, failure, input.plan.call),
      );
    },
  });
  const sendVerdict = React.useCallback(
    // `reviewed`: what the swipe captured (the revision of the diff the card
    // showed). The deck sends it after the Undo window, unchanged.
    (item: ReviewItem, verdict: ReviewVerdict, text?: string, reviewed?: ReviewedAccept) => {
      const plan = planReviewVerdict(item.id, verdict, text, reviewed);
      if (!plan) return Promise.resolve();
      // Settles once the list holds the result (useReviewVerdict's onSuccess
      // writes it); the deck keeps the card hidden until then. Errors toast
      // through the hook's onError.
      return verdictMutation.mutateAsync({
        itemId: item.id,
        verdict,
        plan,
        kind: item.kind,
        number: item.kind === 'change' ? item.detail.number : undefined,
      }).catch(() => undefined);
    },
    [verdictMutation],
  );

  // Session titles name the thread a connector approval came from.
  const sessionsQuery = useProjectSessions(projectId, { poll: false });
  const sessionLabels = React.useMemo(() => {
    const labels: Record<string, string> = {};
    for (const session of sessionsQuery.data ?? []) {
      labels[session.session_id] = sessionDisplayTitle(session);
    }
    return labels;
  }, [sessionsQuery.data]);

  // One segment, a page at a time: the server filters it (KRTX-2316).
  // Pause only the 8 s interval while blurred so cached items stay on screen.
  const reviewQuery = React.useMemo(() => ({ segment }), [segment]);
  const {
    data,
    isPending,
    isError,
    error,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useReviewItems(projectId, { sessionLabels, query: reviewQuery, poll: isFocused });
  const pending = Boolean(projectId) && isPending;
  // Only a pull shows the refresh spinner. The 8 s poll refetches silently:
  // `isRefetching` would show the spinner and push the list down on every poll.
  const [pulling, setPulling] = React.useState(false);
  const handlePull = React.useCallback(() => {
    setPulling(true);
    void refetch().finally(() => setPulling(false));
  }, [refetch]);
  const items = React.useMemo(() => data ?? [], [data]);

  // A verdict made here moves its item out of the segment at the tap.
  const visible = React.useMemo(
    () =>
      items.filter((item) => reviewSegmentForStatus(item.status) === segment),
    [items, segment],
  );
  // The deck reads one page at a time: as it runs low, the next page loads.
  React.useEffect(() => {
    if (cards && visible.length < 3 && hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [cards, visible.length, hasNextPage, isFetchingNextPage, fetchNextPage]);
  const toneColor = React.useCallback(
    (tone: ReviewTone) =>
      tone === 'muted'
        ? (isDark ? THEME.dark : THEME.light).mutedForeground
        : THEME.accent[isDark ? 'dark' : 'light'][tone],
    [isDark],
  );
  // Read from the live list, so a verdict made elsewhere updates the open sheet.
  // The list holds one segment: a verdict moves the item out of it on the next
  // read, so the sheet keeps the last copy it showed.
  const found = React.useMemo<ReviewItem | null>(
    () => items.find((item) => item.id === selectedId) ?? null,
    [items, selectedId],
  );
  const [lastShown, setLastShown] = React.useState<ReviewItem | null>(null);
  React.useEffect(() => {
    if (found) setLastShown(found);
  }, [found]);
  const selected = found ?? (lastShown?.id === selectedId ? lastShown : null);

  const openItem = React.useCallback((id: string) => {
    haptics.tap();
    setSelectedId(id);
    sheetRef.current?.open();
  }, []);

  const handleOpenAdd = React.useCallback(() => {
    haptics.tap();
    createSheetRef.current?.present();
  }, []);

  const handleOpenVersions = React.useCallback(() => {
    haptics.tap();
    setVersionsOpened(true);
    versionsSheetRef.current?.present();
  }, []);

  const handleSelectSegment = React.useCallback(
    (index: number) => {
      const next = REVIEW_SEGMENTS[index].key;
      if (next === segment) return;
      haptics.selection();
      setSegment(next);
    },
    [segment],
  );

  const headerScroll = useCollapsibleHeaderScroll();
  const scrollY = headerScroll?.scrollY;
  const headerOnScroll = headerScroll?.onScroll;
  const headerInset = headerScroll?.headerInset ?? 0;
  const useCollapsible = Boolean(onOpenDrawer);
  const pageTitle = page.label || 'Review';

  React.useEffect(() => {
    if (scrollY) scrollY.value = 0;
  }, [cards, segment, scrollY]);

  const scrollContentStyle = React.useMemo(
    () => ({ paddingTop: useCollapsible ? headerInset : 0, paddingBottom: contentInset }),
    [useCollapsible, headerInset, contentInset],
  );
  const refreshControl = React.useMemo(
    () => (
      <AppRefreshControl
        refreshing={pulling}
        onRefresh={handlePull}
        progressViewOffset={useCollapsible ? headerInset : 0}
      />
    ),
    [pulling, handlePull, useCollapsible, headerInset],
  );

  const headerRightActions = (
    <>
      {deckEnabled && segment === 'needs_you' ? (
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={() => {
            haptics.selection();
            setView(cards ? 'list' : 'cards');
          }}
          accessibilityLabel={cards ? 'Show as list' : 'Show as cards'}>
          <Icon as={cards ? ListIcon : CardsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={handleOpenVersions}
        accessibilityLabel="Versions"
        accessibilityHint="Opens the workspace's versions">
        <Icon as={ClockCounterClockwiseIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
      </Button>
    </>
  );

  const showListRows = !pending && !(isError && !data) && visible.length > 0;
  const listData = showListRows ? visible : EMPTY_REVIEW_ITEMS;
  const renderReviewItem = React.useCallback<ListRenderItem<ReviewItem>>(
    ({ item, index }) => (
      <View className="px-4">
        <SettingsGroupItem index={index} count={visible.length}>
          <ReviewListRow item={item} toneColor={toneColor} onOpen={openItem} />
        </SettingsGroupItem>
      </View>
    ),
    [visible.length, toneColor, openItem],
  );

  const listStateBody = pending ? (
    <View className="gap-3 px-4 pt-3">
      <Skeleton className="h-14 w-full rounded-2xl" />
      <Skeleton className="h-14 w-full rounded-2xl" />
      <Skeleton className="h-14 w-full rounded-2xl" />
    </View>
  ) : isError && !data ? (
    <View className="items-center gap-4 px-6 pt-16">
      <Text variant="muted" className="text-center">
        {(error as Error)?.message ?? 'The review items did not load'}
      </Text>
      <Button variant="secondary" size="lg" className="rounded-full" onPress={() => void refetch()}>
        <Text>Try again</Text>
      </Button>
    </View>
  ) : visible.length === 0 && !hasNextPage ? (
    <View className="items-center px-6 pt-16">
      <Text variant="muted">{EMPTY_TITLE[segment]}</Text>
    </View>
  ) : undefined;

  const listFooter =
    !pending && !(isError && !data) && hasNextPage ? (
      <View className="px-4">
        <Button
          variant="secondary"
          size="sm"
          className="mt-3 self-center rounded-full"
          disabled={isFetchingNextPage}
          onPress={() => void fetchNextPage()}>
          <Text>{t('common.loadMore')}</Text>
        </Button>
      </View>
    ) : undefined;

  const branches = branchesQuery.data?.branches ?? EMPTY_BRANCHES;
  const branchesPending = versionsOpened && branchesQuery.isPending;
  const showBranches = !branchesPending && !(branchesQuery.isError && !branchesQuery.data) && branches.length > 0;
  const renderBranchItem = React.useCallback<ListRenderItem<ProjectBranch>>(
    ({ item, index }) => <VersionBranchRow branch={item} index={index} count={branches.length} />,
    [branches.length],
  );
  const versionsEmpty = branchesPending ? (
    <View className="gap-3 px-4 pt-2">
      <Skeleton className="h-12 w-full rounded-2xl" />
      <Skeleton className="h-12 w-full rounded-2xl" />
    </View>
  ) : branchesQuery.isError && !branchesQuery.data ? (
    <View className="items-center gap-3 px-6 py-8">
      <Text variant="muted" className="text-center">
        The versions did not load.
      </Text>
      <Button
        variant="secondary"
        size="sm"
        className="rounded-full"
        onPress={() => {
          haptics.tap();
          void branchesQuery.refetch();
        }}>
        <Text>Try again</Text>
      </Button>
    </View>
  ) : (
    <Text variant="muted" className="px-6 py-6">
      No versions yet
    </Text>
  );

  const deckView = (
    <ReviewSwipeDeck
      projectId={projectId}
      items={visible}
      allows={(item, verdict) => reviewVerdictAllowed(item, verdict, cans)}
      onDecide={sendVerdict}
      onOpen={(item) => openItem(item.id)}
      onConfirmMerge={(item) => {
        haptics.tap();
        setSelectedId(item.id);
        sheetRef.current?.confirmMerge(item);
      }}
      onSendBack={(item) => {
        haptics.tap();
        setSelectedId(item.id);
        sheetRef.current?.openSendBack();
      }}
      // Keeps the swipe deck above the pinned segment bar.
      bottomInset={contentInset}
      onShowDone={() => {
        // Off Needs you the page is the list, with its segment bar.
        haptics.selection();
        setSegment('done');
      }}
    />
  );

  const pinnedSegments = (
    /* Pinned bottom bar: the floating capsule, over a fade of
       the page — accessible in both list and card modes. */
    // Its own layer above the deck: a card (shadow, tilt, its action row) never draws over the tabs.
    <View pointerEvents="box-none" style={SEGMENTS_LAYER}>
      <PinnedBar controlHeight={FLOATING_BAR_HEIGHT} background={pageBackground} className="justify-center px-4">
        <FloatingTabCapsule
          glass
          items={SEGMENT_TABS}
          activeIndex={REVIEW_SEGMENTS.findIndex(({ key }) => key === segment)}
          onSelect={handleSelectSegment}
        />
      </PinnedBar>
    </View>
  );

  return (
    <View className="flex-1 bg-background">
      {useCollapsible ? (
        <>
          <CollapsibleLargeHeader
            title={pageTitle}
            scrollY={scrollY}
            onOpenDrawer={onOpenDrawer}
            onAdd={canOpenChange ? handleOpenAdd : undefined}
            addLabel="Open a change request"
            rightActions={headerRightActions}
          />
          <View className="flex-1">
            {cards && !pending && !(isError && !data) ? (
              <View className="flex-1" style={{ paddingTop: headerInset }}>
                <CollapsibleLargeTitle title={pageTitle} scrollY={scrollY} />
                {deckView}
              </View>
            ) : (
              <AnimatedReviewFlatList
                style={{ flex: 1 }}
                data={listData}
                keyExtractor={reviewItemKey}
                renderItem={renderReviewItem}
                ListHeaderComponent={
                  <>
                    <CollapsibleLargeTitle title={pageTitle} scrollY={scrollY} />
                    {showListRows ? <View className="h-1" /> : null}
                  </>
                }
                ListEmptyComponent={listStateBody}
                ListFooterComponent={listFooter}
                onScroll={headerOnScroll}
                scrollEventThrottle={16}
                contentContainerStyle={scrollContentStyle}
                showsVerticalScrollIndicator={false}
                windowSize={5}
                maxToRenderPerBatch={6}
                initialNumToRender={10}
                updateCellsBatchingPeriod={50}
                refreshControl={refreshControl}
              />
            )}
            {pinnedSegments}
          </View>
        </>
      ) : (
        <>
          <PageHeader
            title={page.label}
            onOpenDrawer={onOpenDrawer}
            onAdd={canOpenChange ? handleOpenAdd : undefined}
            addLabel="Open a change request"
            rightActions={headerRightActions}
          />

          {/* Above the header (zIndex 1) while cards show: a card dragged up and
              tilted draws over it instead of being cut by it. */}
          <PageContent style={cards ? { zIndex: 2 } : undefined}>
            <View className="flex-1">
              {cards && !pending && !(isError && !data) ? (
                deckView
              ) : (
                <FlatList
                  style={{ flex: 1 }}
                  data={listData}
                  keyExtractor={reviewItemKey}
                  renderItem={renderReviewItem}
                  ListHeaderComponent={showListRows ? <View className="h-1" /> : undefined}
                  ListEmptyComponent={listStateBody}
                  ListFooterComponent={listFooter}
                  contentContainerStyle={scrollContentStyle}
                  showsVerticalScrollIndicator={false}
                  windowSize={5}
                  maxToRenderPerBatch={6}
                  initialNumToRender={10}
                  updateCellsBatchingPeriod={50}
                  refreshControl={refreshControl}
                />
              )}
              {pinnedSegments}
            </View>
          </PageContent>
        </>
      )}

      {/* Open a change request. The new request is a review item. */}
      <KortixBottomSheetModal
        ref={createSheetRef}
        snapPoints={['88%']}
        enableDynamicSizing={false}
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore"
>
        <OpenCRSheet
          projectId={projectId}
          isDark={isDark}
          onClose={() => createSheetRef.current?.dismiss()}
          onCreated={(_crId, number) => {
            createSheetRef.current?.dismiss();
            setSegment('needs_you');
            void queryClient.invalidateQueries({ queryKey: reviewKeys.list(projectId) });
            toast.success(`Opened change request #${number}`);
          }}
        />
      </KortixBottomSheetModal>

      {/* The project's versions (branches). Each row is a `SettingsRow`: the
          default branch takes a check mark instead of a "default" badge, and
          there's no leading git-branch icon — the ref name carries it. */}
      <KortixBottomSheetModal
        ref={versionsSheetRef}
        title="Versions"
        snapPoints={VERSIONS_SNAP_POINTS}
        enableDynamicSizing={false}
        enablePanDownToClose>
        <SheetFlatList
          style={{ flex: 1 }}
          data={showBranches ? branches : EMPTY_BRANCHES}
          keyExtractor={branchKey}
          renderItem={renderBranchItem}
          ListEmptyComponent={versionsEmpty}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingTop: 4, paddingBottom: Math.max(insets.bottom, 16) + 8 }}
          windowSize={5}
          maxToRenderPerBatch={8}
          initialNumToRender={12}
          updateCellsBatchingPeriod={50}
        />
      </KortixBottomSheetModal>

      <ReviewDetailSheet
        ref={sheetRef}
        projectId={projectId}
        // The selection stays after close: clearing it would empty the sheet
        // while it animates away.
        item={selected}
        onOpenSession={onOpenSession}
      />
    </View>
  );
}
