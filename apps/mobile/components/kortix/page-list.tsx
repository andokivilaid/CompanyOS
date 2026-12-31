/**
 * PageList — the scrolling list of a project tool page (Agents, Skills,
 * Schedules, Secrets): one place for its states and its edges, so
 * every list page reads the same (Jay, 2026-09-22).
 *
 * - loading: three `Skeleton` rows. Never an `ActivityIndicator`.
 * - error (and nothing to show): the message, one muted line, and a secondary
 *   `lg` pill "Try again".
 * - empty: one muted line. No icon, no button: the page's create action is the
 *   header's `+`.
 * - rows: the children, usually `ListRow`s with no icon tile.
 *
 * The list fades at both ends (`scroll-fade`): the bottom always, the top once a
 * row has scrolled under the search field. The content pads by the bottom fade,
 * so the last row can rest above it. With `bottomInset` (a page with a
 * `BottomSearchBar`, iOS) the content pads by that inset instead, the bar
 * draws the bottom fade, and a drag on the list closes the keyboard.
 *
 * Rows come one of two ways:
 * - `data` + `renderItem` + `keyExtractor`: a virtualised `FlatList` (COR-155),
 *   so a project with hundreds of schedules or secrets mounts only the rows on
 *   screen. Draw each row as a `SettingsGroupItem` (settings-list) to keep the
 *   group's look. `header` / `footer` scroll with the rows.
 * - `children`: a plain `ScrollView`, for a short fixed page (project Settings).
 */
import * as React from 'react';
import { Platform, View, type FlatListProps, type ListRenderItem } from 'react-native';
import Animated, { useAnimatedScrollHandler, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AppRefreshControl } from '@/components/kortix/refresh-control';

import {
  BOTTOM_FADE_HEIGHT,
  BottomFade,
  TopFade,
  useScrollFade,
} from '@/components/kortix/scroll-fade';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';

interface PageListProps<T = unknown> {
  isLoading?: boolean;
  /** Shown with "Try again" when set. Pass it only when there is nothing to list. */
  errorMessage?: string | null;
  onRetry?: () => void;
  /** Shown when set: "No schedules yet", "No matching schedules", a no-access line. */
  emptyLabel?: string | null;
  /** Pull to refresh. Only a pull shows the spinner; a background poll does not. */
  onRefresh?: () => Promise<unknown>;
  /** Content above the rows that scrolls with them (a count line, a banner). */
  header?: React.ReactNode;
  /** Content below the rows that scrolls with them. */
  footer?: React.ReactNode;
  children?: React.ReactNode;
  /** Virtualised rows. With `data`, `children` is ignored. */
  data?: readonly T[];
  renderItem?: (item: T, index: number) => React.ReactElement | null;
  keyExtractor?: (item: T, index: number) => string;
  /** Which rows are on screen (Apps mounts a preview only for those). Pass a stable function. */
  onViewableItemsChanged?: FlatListProps<T>['onViewableItemsChanged'];
  viewabilityConfig?: FlatListProps<T>['viewabilityConfig'];
  /** End padding for a list under a `BottomSearchBar` (`useBottomSearchInset()`). Replaces the bottom fade. */
  bottomInset?: number;
  /** Optional external UI-thread scrollY shared value (drives `CollapsibleLargeHeader`). */
  scrollY?: SharedValue<number>;
  /** Top content padding (used with a floating `CollapsibleLargeHeader`). Suppresses the plain TopFade. */
  topInset?: number;
  /** Virtualised list batching (`FlatList` only). */
  initialNumToRender?: number;
  maxToRenderPerBatch?: number;
  windowSize?: number;
}

export function PageList<T = unknown>({
  isLoading = false,
  errorMessage = null,
  onRetry,
  emptyLabel = null,
  onRefresh,
  header,
  footer,
  children,
  data,
  renderItem,
  keyExtractor,
  onViewableItemsChanged,
  viewabilityConfig,
  bottomInset,
  scrollY: externalScrollY,
  topInset,
  initialNumToRender = 6,
  maxToRenderPerBatch = 4,
  windowSize = 5,
}: PageListProps<T>) {
  const insets = useSafeAreaInsets();
  const { onScroll: fadeOnScroll, topFadeStyle } = useScrollFade();
  const externalOnScroll = useAnimatedScrollHandler((event) => {
    if (externalScrollY) {
      externalScrollY.value = event.contentOffset.y;
    }
  });
  const onScroll = externalScrollY ? externalOnScroll : fadeOnScroll;
  const showTopFade = topInset == null;
  const [pulling, setPulling] = React.useState(false);
  const handlePull = React.useCallback(() => {
    if (!onRefresh) return;
    setPulling(true);
    void onRefresh().finally(() => setPulling(false));
  }, [onRefresh]);

  const refreshControl = onRefresh ? (
    <AppRefreshControl
      refreshing={pulling}
      onRefresh={handlePull}
      progressViewOffset={topInset ?? 0}
    />
  ) : undefined;
  const underBar = bottomInset != null;
  const contentContainerStyle = React.useMemo(
    () => ({
      paddingTop: topInset ?? 0,
      paddingBottom: underBar ? bottomInset : BOTTOM_FADE_HEIGHT + insets.bottom,
    }),
    [topInset, underBar, bottomInset, insets.bottom]
  );
  const keyboardDismissMode = Platform.OS === 'android' || underBar ? ('on-drag' as const) : undefined;
  const state = isLoading ? 'loading' : errorMessage ? 'error' : emptyLabel ? 'empty' : 'rows';

  const flatRenderItem = React.useCallback<ListRenderItem<T>>(
    ({ item, index }) => (renderItem ? renderItem(item, index) : null),
    [renderItem]
  );

  const listHeaderComponent = React.useMemo(
    () =>
      state === 'rows' ? (
        <>{header}</>
      ) : (
        <>
          {header}
          <PageListState
            state={state}
            errorMessage={errorMessage}
            emptyLabel={emptyLabel}
            onRetry={onRetry}
          />
        </>
      ),
    [emptyLabel, errorMessage, header, onRetry, state]
  );

  const listFooterComponent = React.useMemo(
    () => (footer ? <>{footer}</> : undefined),
    [footer]
  );

  if (data) {
    return (
      <View className="flex-1">
        <Animated.FlatList
          style={{ flex: 1 }}
          data={state === 'rows' ? (data as T[]) : EMPTY}
          renderItem={flatRenderItem}
          keyExtractor={keyExtractor}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          ListHeaderComponent={listHeaderComponent}
          ListFooterComponent={listFooterComponent}
          onScroll={onScroll}
          scrollEventThrottle={16}
          contentContainerStyle={contentContainerStyle}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={keyboardDismissMode}
          initialNumToRender={initialNumToRender}
          maxToRenderPerBatch={maxToRenderPerBatch}
          windowSize={windowSize}
          refreshControl={refreshControl}
        />
        {showTopFade ? <TopFade style={topFadeStyle} /> : null}
        {underBar ? null : <BottomFade />}
      </View>
    );
  }

  return (
    <View className="flex-1">
      <Animated.ScrollView
        className="flex-1"
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={contentContainerStyle}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={keyboardDismissMode}
        refreshControl={refreshControl}>
        {state === 'rows' ? (
          <>
            {header}
            {children}
          </>
        ) : (
          <>
            {header}
            <PageListState
              state={state}
              errorMessage={errorMessage}
              emptyLabel={emptyLabel}
              onRetry={onRetry}
            />
          </>
        )}
        {footer}
      </Animated.ScrollView>
      {showTopFade ? <TopFade style={topFadeStyle} /> : null}
      {underBar ? null : <BottomFade />}
    </View>
  );
}

const EMPTY: never[] = [];

/** The loading / error / empty body, shared by both modes. */
function PageListState({
  state,
  errorMessage,
  emptyLabel,
  onRetry,
}: {
  state: 'loading' | 'error' | 'empty';
  errorMessage: string | null;
  emptyLabel: string | null;
  onRetry?: () => void;
}) {
  if (state === 'loading') {
    return (
      <View className="gap-3 px-4 pt-3">
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </View>
    );
  }
  if (state === 'error') {
    return (
      <View className="items-center gap-4 px-6 pt-16">
        <Text variant="muted" className="text-center">
          {errorMessage}
        </Text>
        {onRetry ? (
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              onRetry();
            }}>
            <Text>Try again</Text>
          </Button>
        ) : null}
      </View>
    );
  }
  return (
    <View className="items-center px-6 pt-16">
      <Text variant="muted" className="text-center">
        {emptyLabel}
      </Text>
    </View>
  );
}

/** A 6pt status dot for a row's trailing slot: on (green) or off (muted). */
export function StatusDot({ on, label }: { on: boolean; label: string }) {
  return (
    <View
      accessibilityLabel={label}
      className={on ? 'size-1.5 rounded-full bg-kortix-green' : 'size-1.5 rounded-full bg-muted-foreground/40'}
    />
  );
}
