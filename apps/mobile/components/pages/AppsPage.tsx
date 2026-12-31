/**
 * AppsPage (`page:apps`) — the project's Apps, the web Apps page's cards
 * (`apps-view.tsx`): one compact card per App — a live preview of its page
 * on top, then its name and runtime state — and a tap that opens it, the same
 * two hops web's `?open_app=` link runs, a short-lived access session then
 * the URL, in the in-app browser instead of an iframe. Apps are deployed from
 * a sandbox with `kortix apps deploy`, so the page has no create action: it
 * is a list you open things from. The Schedules page's search pill sits under
 * the header and filters the cards by name and slug; on iOS the search sits at
 * the bottom instead (`BottomSearchBar fieldAtRest`: the full-width field, with an X while it is focused; no action).
 *
 * The preview (KRTX-2183; rules in `lib/projects/app-preview.ts`) is a
 * WebView that takes no input, mounted only while its card is on screen, the
 * page is focused, the app is in the foreground and no App is open in the
 * browser; at most `PREVIEW_CONCURRENCY` exist at once. A preview that fails
 * or takes longer than `PREVIEW_TIMEOUT_MS` shows the App glyph until the
 * next pull to refresh.
 */

import { type App, createAppAccessSession, listApps } from '@kortix/sdk';
import { useAppAccess } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import { useColorScheme } from 'nativewind';
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, View, type ListViewToken } from 'react-native';
import { WebView } from 'react-native-webview';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { PageList } from '@/components/kortix/page-list';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { LockIcon, SquaresFourIcon } from '@/lib/icons';
import {
  PREVIEW_ASPECT,
  PREVIEW_INJECTED_JS,
  PREVIEW_TIMEOUT_MS,
  allowPreviewNavigation,
  appPreviewState,
  createPreviewSlots,
  previewKey,
  type PreviewSlots,
} from '@/lib/projects/app-preview';
import { AppAccessDeniedError, appStatus, openApp } from '@/lib/projects/apps';
import { projectKeys } from '@/lib/projects/hooks';
import { openLink } from '@/lib/utils/open-link';
import { THEME } from '@/lib/utils/theme';
import { decidePreviewNavigation } from '@/lib/utils/html-embed';
import { filterByQuery, noResultsLabel } from '@/lib/ui/search-filter';

import type { PageTab } from '@/stores/tab-store';

interface AppsPageProps {
  page: PageTab;
  projectId: string;
  onOpenDrawer?: () => void;
}

const VIEWABILITY = { itemVisiblePercentThreshold: 10 };
const appKeyExtractor = (app: App) => app.app_id;

/** Ref-backed per-key membership tracker so scroll viewability updates only affected cards. */
class KeySetTracker {
  private keys = new Set<string>();
  private listeners = new Map<string, Set<() => void>>();

  has(key: string): boolean {
    return this.keys.has(key);
  }

  replace(nextKeys: Iterable<string>) {
    const next = new Set(nextKeys);
    const changed: string[] = [];
    for (const key of this.keys) {
      if (!next.has(key)) changed.push(key);
    }
    for (const key of next) {
      if (!this.keys.has(key)) changed.push(key);
    }
    this.keys = next;
    for (const key of changed) this.notify(key);
  }

  add(key: string) {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.notify(key);
  }

  clear() {
    if (this.keys.size === 0) return;
    const prev = Array.from(this.keys);
    this.keys.clear();
    for (const key of prev) this.notify(key);
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.listeners.delete(key);
    };
  }

  private notify(key: string) {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const listener of set) listener();
  }
}

function useTrackedKey(tracker: KeySetTracker, key: string): boolean {
  return useSyncExternalStore(
    useCallback((listener) => tracker.subscribe(key, listener), [tracker, key]),
    () => tracker.has(key),
    () => false,
  );
}

export function AppsPage({ page, projectId, onOpenDrawer }: AppsPageProps) {
  const { colorScheme } = useColorScheme();
  const bgColor = colorScheme === 'dark' ? THEME.dark.background : THEME.light.background;
  const toast = useToast();

  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: projectKeys.apps(projectId),
    queryFn: () => listApps(projectId),
    enabled: !!projectId,
    staleTime: 10_000,
  });
  const apps = data ?? [];
  const [search, setSearch] = useState('');
  const filtered = useMemo(() => filterByQuery(data ?? [], search, (app) => [app.name, app.slug]), [data, search]);
  const bottomSearch = usesBottomSearch();
  const bottomInset = useBottomSearchInset();

  // Previews run only while someone can see them.
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) =>
      setForeground(state === 'active'),
    );
    return () => subscription.remove();
  }, []);
  // An App open in the in-app browser: iOS keeps AppState active under it.
  const [browsing, setBrowsing] = useState(false);
  const previewsOn = focused && foreground && !browsing;

  const [slots] = useState(createPreviewSlots);
  const visibilityTracker = useMemo(() => new KeySetTracker(), []);
  // FlatList refuses a changed `onViewableItemsChanged`: keep one function.
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    visibilityTracker.replace(viewableItems.map((item) => item.key));
  }).current;

  // Failed previews stay on their fallback until a pull to refresh.
  const failedTracker = useMemo(() => new KeySetTracker(), []);
  const [generation, setGeneration] = useState(0);
  const markFailed = useCallback(
    (key: string) => {
      failedTracker.add(key);
    },
    [failedTracker],
  );
  const refresh = useCallback(() => {
    failedTracker.clear();
    setGeneration((value) => value + 1);
    return refetch();
  }, [failedTracker, refetch]);

  const openingRef = useRef<Set<string>>(new Set());
  const openOne = useCallback(
    (app: App) => {
      if (openingRef.current.has(app.app_id)) return;
      openingRef.current.add(app.app_id);
      haptics.tap();
      setBrowsing(true);
      void openApp(app, {
        createSession: () => createAppAccessSession(projectId, app.app_id),
        openLink,
      })
        .catch((openError: unknown) => {
          toast.error(
            openError instanceof AppAccessDeniedError
              ? openError.message
              : openError instanceof Error
                ? openError.message
                : 'Could not open this app',
          );
        })
        .finally(() => {
          openingRef.current.delete(app.app_id);
          if (openingRef.current.size === 0) setBrowsing(false);
        });
    },
    [projectId, toast],
  );

  const renderAppItem = useCallback(
    (app: App) => (
      <AppCard
        app={app}
        projectId={projectId}
        slots={slots}
        previewsOn={previewsOn}
        visibilityTracker={visibilityTracker}
        failedTracker={failedTracker}
        generation={generation}
        onFail={markFailed}
        onOpen={openOne}
      />
    ),
    [failedTracker, generation, markFailed, openOne, previewsOn, projectId, slots, visibilityTracker],
  );

  return (
    <View style={{ flex: 1, backgroundColor: bgColor }}>
      <PageHeader title={page.label} onOpenDrawer={onOpenDrawer} />

      <PageContent>
        {bottomSearch ? null : <SearchListHeader value={search} onChangeText={setSearch} placeholder="Search apps" />}

        <PageList<App>
          isLoading={!!projectId && isPending}
          errorMessage={
            isError && apps.length === 0
              ? ((error as Error)?.message ?? 'Unable to load apps')
              : null
          }
          onRetry={() => void refetch()}
          onRefresh={refresh}
          emptyLabel={apps.length === 0 ? 'No apps yet' : filtered.length === 0 ? noResultsLabel(search) : null}
          header={<View className="h-1" />}
          bottomInset={bottomSearch ? bottomInset : undefined}
          data={filtered}
          keyExtractor={appKeyExtractor}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={VIEWABILITY}
          renderItem={renderAppItem}
        />
      </PageContent>

      <BottomSearchBar value={search} onChangeText={setSearch} placeholder="Search apps" fieldAtRest background={bgColor} />
    </View>
  );
}

const AppCard = memo(function AppCard({
  app,
  projectId,
  slots,
  previewsOn,
  visibilityTracker,
  failedTracker,
  generation,
  onFail,
  onOpen,
}: {
  app: App;
  projectId: string;
  slots: PreviewSlots;
  previewsOn: boolean;
  visibilityTracker: KeySetTracker;
  failedTracker: KeySetTracker;
  generation: number;
  onFail: (key: string) => void;
  onOpen: (app: App) => void;
}) {
  const state = appPreviewState(app);
  const denied = state === 'denied';
  const key = previewKey(app);
  const isVisible = useTrackedKey(visibilityTracker, app.app_id);
  const failed = useTrackedKey(failedTracker, key);
  const onScreen = previewsOn && isVisible;
  const wantsPreview = state === 'live' && onScreen && !failed;

  useEffect(() => {
    if (!wantsPreview) return;
    slots.want(key);
    return () => slots.drop(key);
  }, [wantsPreview, slots, key]);
  const hasSlot = useSyncExternalStore(slots.subscribe, () => slots.granted(key));
  const granted = wantsPreview && hasSlot;

  // The same cached access session web's card uses (4 min fresh, 5 min valid).
  const access = useAppAccess(projectId, app.app_id, { policy: false, session: granted });
  const sessionFailed = granted && access.session.isError;
  useEffect(() => {
    if (sessionFailed) onFail(key);
  }, [sessionFailed, onFail, key]);
  const url = granted ? access.session.data?.url : undefined;

  return (
    <View className="px-4 pb-3">
      <SettingsGroupItem index={0} count={1}>
        <Pressable
          onPress={() => onOpen(app)}
          disabled={denied}
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          className="bg-muted active:opacity-80"
          style={{ aspectRatio: PREVIEW_ASPECT, opacity: denied ? 0.5 : 1 }}>
          {url ? (
            <AppPreviewFrame key={`${key}:${generation}`} url={url} onFail={() => onFail(key)} />
          ) : granted ? (
            <View className="flex-1 items-center justify-center">
              <KortixLoader />
            </View>
          ) : (
            <View className="flex-1 items-center justify-center">
              <Icon
                as={denied ? LockIcon : SquaresFourIcon}
                size={24}
                className="text-muted-foreground/70"
              />
            </View>
          )}
        </Pressable>
        <SettingsRow
          icon={SquaresFourIcon}
          label={app.name}
          value={denied ? 'No access' : appStatus(app)}
          disabled={denied}
          external={!denied}
          onPress={() => onOpen(app)}
        />
      </SettingsGroupItem>
    </View>
  );
});

/**
 * The page itself, laid out at a desktop width and scaled into the card
 * (`PREVIEW_INJECTED_JS`). No input: `pointerEvents="none"` sends every touch
 * to the card. Hidden behind the loader until it has loaded. A new pull to
 * refresh (`generation`) or a new release (`previewKey`) mounts a fresh one.
 */
function AppPreviewFrame({ url, onFail }: { url: string; onFail: () => void }) {
  // Read once: a refetched access session mints a new URL, and following it
  // would reload a preview that is already showing.
  const [source] = useState(() => ({ uri: url }));
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const onFailRef = useRef(onFail);
  onFailRef.current = onFail;

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!loadedRef.current) onFailRef.current();
    }, PREVIEW_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <View className="flex-1" pointerEvents="none">
      <WebView
        source={source}
        style={{ flex: 1, backgroundColor: 'transparent', opacity: loaded ? 1 : 0 }}
        injectedJavaScriptBeforeContentLoaded={PREVIEW_INJECTED_JS}
        javaScriptEnabled
        scalesPageToFit
        scrollEnabled={false}
        bounces={false}
        overScrollMode="never"
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        mediaPlaybackRequiresUserAction
        mediaCapturePermissionGrantType="deny"
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        allowsLinkPreview={false}
        textInteractionEnabled={false}
        geolocationEnabled={false}
        // `*`: every navigation reaches the guard below. With the library's
        // default http(s)-only whitelist, a `tel:` / `mailto:` / deep-link
        // URL goes straight to `Linking.openURL` and the guard never runs
        // (Strix CWE-749). The guard then allows only http(s), first load only.
        originWhitelist={['*']}
        onShouldStartLoadWithRequest={(request) =>
          decidePreviewNavigation(request.url, { mode: 'browser' }) === 'allow' &&
          allowPreviewNavigation(loadedRef.current, request.isTopFrame)
        }
        onLoad={() => {
          loadedRef.current = true;
          setLoaded(true);
        }}
        onError={() => onFailRef.current()}
        onHttpError={() => onFailRef.current()}
      />
      {loaded ? null : (
        <View className="absolute inset-0 items-center justify-center">
          <KortixLoader />
        </View>
      )}
    </View>
  );
}
