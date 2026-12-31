/**
 * ArtifactsPage (`/projects/[id]/artifacts`) — the project's Library, styled
 * with the Claude iOS 26 editorial experience:
 *
 * - Scroll-collapsing large header (`CollapsibleLargeHeader` +
 *   `CollapsibleLargeTitle`) driven 100% on the UI thread via Reanimated.
 * - Top-right Liquid Glass `···` `NativeMenuButton` on iOS (Grid/List toggle,
 *   Filter submenu, Sort by submenu) and full-parity `NativeSelect` controls
 *   on Android.
 * - Horizontal continuous-corner folder chips strip below the large title.
 * - Editorial 16:9 preview card grid (default) + compact grouped list view
 *   (persisted to AsyncStorage), with ref-backed viewport visibility tracking
 *   so scrolling never re-renders the page or sibling rows.
 * - iOS native `UIContextMenuInteraction` long-press menu (`NativeContextMenu`)
 *   and Android `ArtifactActionsSheet` fallback. The card's `···` opens that
 *   sheet on both.
 * - Card tap measures exact window bounds (`measureInWindow`) and passes the
 *   already-decoded preview snapshot into `useArtifactViewerStore` for a
 *   zero-flash 120fps card-to-fullscreen FLIP reveal.
 */

import * as React from 'react';
import {
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  View,
  type ListViewToken,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import {
  type App,
  type Artifact,
  type ArtifactFolder,
  type ArtifactListScope,
  createAppAccessSession,
  listApps,
} from '@kortix/sdk';
import {
  useArtifactFolders,
  useArtifactMutations,
  useArtifacts,
  useFeatureFlag,
} from '@kortix/sdk/react';

import {
  ArtifactActionsSheet,
  type ArtifactActionsSheetRef,
} from '@/components/artifacts/ArtifactActionsSheet';
import { ArtifactFolderGlyph, folderChildren } from '@/components/artifacts/artifact-folders';
import { KIND_ICONS, artifactIcon } from '@/components/artifacts/kind-icons';
import {
  AppThumbnail,
  ArtifactThumbnail,
  artifactPreviewKey,
  getCachedLibrarySnapshot,
  libraryPreviewConcurrency,
} from '@/components/artifacts/library-thumbnail';
import {
  BottomSearchBar,
  useBottomSearchInset,
  usesBottomSearch,
} from '@/components/kortix/bottom-search-bar';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
  type SFSymbol,
} from '@/components/kortix/native-menu-button';
import { NativeSelect, type NativeSelectOption } from '@/components/kortix/native-select';
import { PageList } from '@/components/kortix/page-list';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { PressableSurface } from '@/components/kortix/pressable-surface';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { useToast } from '@/components/kortix/toast-provider';
import { useProjectDrawerOpen } from '@/components/session/ProjectRoutes';
import type { TriggerRef } from '@rn-primitives/context-menu';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  LIBRARY_KINDS,
  artifactKind,
  artifactMatchesKind,
  artifactShareUrl,
  artifactsEmptyState,
  type LibraryKind,
} from '@/lib/artifacts/artifacts';
import { haptics } from '@/lib/haptics';
import {
  AppWindowIcon,
  ArrowSquareOutIcon,
  ArrowUpRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  CaretUpDownIcon,
  CopyIcon,
  DotsThreeIcon,
  ShareNetworkIcon,
  GlobeIcon,
  ListIcon,
  PushPinIcon,
  SquaresFourIcon,
  XIcon,
} from '@/lib/icons';
import { log } from '@/lib/logger';
import { createPreviewSlots, previewKey, type PreviewSlots } from '@/lib/projects/app-preview';
import { AppAccessDeniedError, appStatus, openApp } from '@/lib/projects/apps';
import { projectKeys } from '@/lib/projects/hooks';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { formatRelativeTime } from '@/lib/ui/format';
import { filterByQuery } from '@/lib/ui/search-filter';
import { useDebouncedValue } from '@/lib/ui/use-debounced-value';
import { openLink } from '@/lib/utils/open-link';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { NativeContextMenu, type NativeContextMenuAction } from '@/modules/kortix-context-menu';
import { useArtifactChatStore } from '@/stores/artifact-chat-store';
import {
  type ArtifactViewerTransition,
  useArtifactViewerStore,
} from '@/stores/artifact-viewer-store';

const SEARCH_DEBOUNCE_MS = 250;
const BAR_CONTROL_HEIGHT = 40;
const VIEW_MODE_STORAGE_KEY = 'kortix.artifacts.viewMode';
/** A row is on screen once a tenth of it shows for 250 ms: a fling loads no preview. */
const VIEWABILITY = { itemVisiblePercentThreshold: 10, minimumViewTime: 250 };
/** Press feedback timing curve (Apple HIG responsive ease-out). */
const PRESS_EASING = Easing.bezier(0.23, 1, 0.32, 1);
const PRESS_IN_MS = 110;
const PRESS_OUT_MS = 150;
/** Grouped list separator inset: 16pt horizontal padding + 56pt thumbnail + 12pt gap. */
const LIST_SEPARATOR_INSET = 16 + 56 + 12;

type LibraryViewMode = 'grid' | 'list';
type LibrarySort = 'updated' | 'name' | 'created';
const MENU_SCOPES: readonly ArtifactListScope[] = ['all', 'pinned', 'mine', 'shared'];
const LIBRARY_SORTS: readonly LibrarySort[] = ['updated', 'name', 'created'];

const SORT_LABELS: Record<LibrarySort, string> = {
  updated: 'Last updated',
  name: 'Name',
  created: 'Created',
};

const SORT_SYMBOLS = {
  updated: 'clock',
  name: 'textformat',
  created: 'calendar',
} as const satisfies Record<LibrarySort, SFSymbol>;

const SCOPE_SYMBOLS = {
  all: 'tray.full',
  pinned: 'pin',
  mine: 'person',
  shared: 'person.2',
} as const satisfies Record<ArtifactListScope, SFSymbol>;

/** The SF Symbol of each Library kind, in the iOS dropdowns and menus. */
const KIND_SYMBOLS = {
  all: 'books.vertical',
  doc: 'doc.text',
  slides: 'rectangle.on.rectangle',
  sheet: 'tablecells',
  page: 'globe',
  canvas: 'square.on.square',
  app: 'macwindow',
} as const satisfies Record<LibraryKind, SFSymbol>;

/** One item of the Library: an artifact or an App. */
type LibraryItem = { type: 'artifact'; artifact: Artifact } | { type: 'app'; app: App };

const itemKey = (item: LibraryItem) =>
  item.type === 'app' ? `app:${item.app.app_id}` : item.artifact.artifact_id;
const itemName = (item: LibraryItem) => (item.type === 'app' ? item.app.name : item.artifact.title);
const itemUpdatedAt = (item: LibraryItem) =>
  item.type === 'app' ? item.app.updated_at : item.artifact.updated_at;
const itemCreatedAt = (item: LibraryItem) =>
  item.type === 'app' ? item.app.created_at : item.artifact.created_at;

/**
 * Ref-backed per-key membership tracker (`useSyncExternalStore`).
 *
 * Replaces `useState<Set<string>>` at the page level so `onViewableItemsChanged`
 * and failed preview callbacks NEVER re-render `ArtifactsPage` or sibling cards
 * during 120fps scrolling — only the specific card whose visibility or failure
 * state changed wakes up.
 */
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
    for (const key of changed) {
      this.notify(key);
    }
  }

  add(key: string) {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.notify(key);
  }

  delete(key: string) {
    if (!this.keys.delete(key)) return;
    this.notify(key);
  }

  clear() {
    if (this.keys.size === 0) return;
    const prev = Array.from(this.keys);
    this.keys.clear();
    for (const key of prev) {
      this.notify(key);
    }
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
  return React.useSyncExternalStore(
    React.useCallback((listener) => tracker.subscribe(key, listener), [tracker, key]),
    () => tracker.has(key),
    () => false
  );
}

interface ArtifactsPageProps {
  projectId: string;
  onOpenDrawer?: () => void;
  /** Opens project home (the drawer's New session); Ask AI attaches the artifact first. */
  onNewChat: () => void;
}

export function ArtifactsPage({ projectId, onOpenDrawer, onNewChat }: ArtifactsPageProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const { confirm, dialog } = useConfirmDialog();
  const tone = useTone();
  const isDark = tone === 'dark';
  const palette = THEME[tone];
  const background = palette.background;
  const glassy = useLiquidGlassAvailable();

  const actionsRef = React.useRef<ArtifactActionsSheetRef>(null);
  const bottomSearch = usesBottomSearch();
  const bottomSearchInset = useBottomSearchInset();
  const pinnedBarInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const { scrollY, headerInset } = useCollapsibleHeaderScroll();

  const [viewMode, setViewMode] = React.useState<LibraryViewMode>('grid');
  const [query, setQuery] = React.useState('');
  const [kind, setKind] = React.useState<LibraryKind>('all');
  const [scope, setScope] = React.useState<ArtifactListScope>('all');
  const [sort, setSort] = React.useState<LibrarySort>('updated');
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);

  // Restore persisted Grid / List view mode preference (defaults to editorial Grid).
  React.useEffect(() => {
    let alive = true;
    void AsyncStorage.getItem(VIEW_MODE_STORAGE_KEY)
      .then((stored) => {
        if (alive && (stored === 'grid' || stored === 'list')) {
          setViewMode(stored);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const chooseViewMode = React.useCallback((next: LibraryViewMode) => {
    haptics.selection();
    setViewMode(next);
    void AsyncStorage.setItem(VIEW_MODE_STORAGE_KEY, next).catch(() => {});
  }, []);

  // Fails closed while the project row loads: no request before the answer.
  const availability = useFeatureFlag(projectId, 'artifacts');
  const available = availability.enabled;
  // Canvases exist only where the `canvas` flag is on: no Canvases filter otherwise.
  const canvasOn = useFeatureFlag(projectId, 'canvas').enabled === true;
  const folders = useArtifactFolders(available ? projectId : null);
  const allFolders = folders.data ?? [];
  const hasAnyFolders = allFolders.length > 0;
  const mutations = useArtifactMutations(projectId);

  const [folderId, setFolderId] = React.useState<string | null>(null);
  const currentFolder = folderId
    ? allFolders.find((folder) => folder.folder_id === folderId)
    : undefined;
  // The open folder was deleted (or moved out of reach): back to the root.
  React.useEffect(() => {
    if (folderId && folders.isSuccess && !currentFolder) setFolderId(null);
  }, [currentFolder, folderId, folders.isSuccess]);
  // Browsing (no search, Show All) lists one level; a filter lists across folders.
  const browsing = !debouncedQuery && scope === 'all';

  const focused = useIsFocused();
  const isDrawerOpen = useProjectDrawerOpen();
  const wantsArtifacts = available && kind !== 'app';
  const artifacts = useArtifacts(
    wantsArtifacts ? projectId : null,
    {
      scope,
      ...(debouncedQuery ? { q: debouncedQuery } : {}),
      ...(folderId ? { folder_id: folderId } : browsing ? { folder_id: 'root' } : {}),
    },
    { poll: focused },
  );
  // Apps are no artifact scope: they list under Show All only.
  const wantsApps = scope === 'all' && (kind === 'all' || kind === 'app');
  const apps = useQuery({
    queryKey: projectKeys.apps(projectId),
    queryFn: () => listApps(projectId),
    enabled: !!projectId && wantsApps,
    staleTime: 10_000,
  });

  const items = React.useMemo<LibraryItem[]>(() => {
    const artifactRows: LibraryItem[] = wantsArtifacts
      ? (artifacts.data ?? [])
          .filter((artifact) => artifactMatchesKind(artifact, kind))
          .map((artifact) => ({ type: 'artifact', artifact }))
      : [];
    const appRows: LibraryItem[] = wantsApps
      ? filterByQuery(
          (apps.data ?? []).filter((app) =>
            folderId
              ? app.folder_id === folderId
              : debouncedQuery || !available
                ? true
                : !app.folder_id
          ),
          debouncedQuery,
          (app) => [app.name, app.slug]
        ).map((app) => ({ type: 'app', app }))
      : [];
    return [...artifactRows, ...appRows].sort((a, b) => {
      if (sort === 'name') {
        return itemName(a).localeCompare(itemName(b), undefined, { sensitivity: 'base' });
      }
      if (sort === 'created') {
        return itemCreatedAt(b).localeCompare(itemCreatedAt(a));
      }
      return itemUpdatedAt(b).localeCompare(itemUpdatedAt(a));
    });
  }, [apps.data, artifacts.data, available, debouncedQuery, folderId, kind, sort, wantsApps, wantsArtifacts]);

  const childFolders = React.useMemo(
    () => (browsing && available ? folderChildren(allFolders, folderId) : []),
    [allFolders, available, browsing, folderId]
  );

  const openFolder = React.useCallback((id: string) => {
    haptics.tap();
    setFolderId(id);
  }, []);
  const goUp = React.useCallback(() => {
    haptics.tap();
    setFolderId(currentFolder?.parent_folder_id ?? null);
  }, [currentFolder]);

  // Android back inside a folder goes up one level only while focused and the drawer is closed.
  React.useEffect(() => {
    if (Platform.OS !== 'android' || !folderId || !focused || isDrawerOpen) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goUp();
      return true;
    });
    return () => subscription.remove();
  }, [folderId, focused, goUp, isDrawerOpen]);

  const openArtifact = React.useCallback(
    (artifact: Artifact, viewerTransition?: ArtifactViewerTransition) => {
      haptics.tap();
      useArtifactViewerStore
        .getState()
        .open(
          { projectId, artifactId: artifact.artifact_id, title: artifact.title },
          viewerTransition
        );
    },
    [projectId]
  );

  // Ref-backed opening tracker for Apps so opening one app never re-renders all cards.
  const openingAppsTracker = React.useMemo(() => new KeySetTracker(), []);
  const openOneApp = React.useCallback(
    (app: App) => {
      if (openingAppsTracker.has(app.app_id)) return;
      haptics.tap();
      openingAppsTracker.add(app.app_id);
      void openApp(app, {
        createSession: () => createAppAccessSession(projectId, app.app_id),
        openLink,
      })
        .catch((openError: unknown) => {
          toast.error(
            openError instanceof AppAccessDeniedError || openError instanceof Error
              ? openError.message
              : t('library.openAppError')
          );
        })
        .finally(() => {
          openingAppsTracker.delete(app.app_id);
        });
    },
    [openingAppsTracker, projectId, t, toast]
  );

  const handleAppContextAction = React.useCallback(
    (app: App, actionId: string) => {
      const appUrl = app.external_url || app.url || '';
      switch (actionId) {
        case 'open':
          openOneApp(app);
          return;
        case 'copy-url': {
          if (!appUrl) return;
          void import('expo-clipboard')
            .then((Clipboard) => Clipboard.setStringAsync(appUrl))
            .then(() => {
              haptics.success();
              toast.success(t('library.urlCopied', { defaultValue: 'URL copied' }));
            })
            .catch((error) => {
              log.warn('[ArtifactsPage] Copy app URL failed:', error);
            });
          return;
        }
        case 'share': {
          if (!appUrl) return;
          haptics.tap();
          Share.share(Platform.OS === 'ios' ? { url: appUrl } : { message: appUrl }).catch(
            (error) => log.warn('[ArtifactsPage] Share app failed:', error)
          );
          return;
        }
        default:
          return;
      }
    },
    [openOneApp, t, toast]
  );

  const openActions = React.useCallback(
    (artifact: Artifact, initialView?: 'options' | 'rename' | 'move') =>
      actionsRef.current?.present(artifact, initialView),
    []
  );
  const askAi = React.useCallback(
    (artifact: Artifact) => {
      useArtifactChatStore.getState().attach(projectId, artifact);
      onNewChat();
    },
    [onNewChat, projectId]
  );

  const handleContextAction = React.useCallback(
    (artifact: Artifact, actionId: string, transition?: ArtifactViewerTransition) => {
      switch (actionId) {
        case 'open':
          openArtifact(artifact, transition);
          return;
        case 'ask-ai':
          haptics.tap();
          askAi(artifact);
          return;
        case 'pin': {
          const nextPinned = !artifact.pinned;
          haptics.tap();
          mutations.pin.mutate(
            { artifactId: artifact.artifact_id, pinned: nextPinned },
            {
              onSuccess: () =>
                toast.success(t(nextPinned ? 'artifacts.pinDone' : 'artifacts.unpinDone')),
              onError: () => {
                haptics.warning();
                toast.error(t('artifacts.actionFailed'));
              },
            }
          );
          return;
        }
        case 'share': {
          haptics.tap();
          const url = artifactShareUrl(artifact);
          Share.share(Platform.OS === 'ios' ? { url } : { message: url }).catch((error) =>
            log.warn('[ArtifactsPage] Share failed:', error)
          );
          return;
        }
        case 'rename':
          openActions(artifact, 'rename');
          return;
        case 'move':
          openActions(artifact, 'move');
          return;
        case 'remove': {
          haptics.warning();
          confirm({
            title: t('artifacts.removeTitle', { name: artifact.title }),
            description: t('artifacts.removeHint'),
            confirmLabel: t('artifacts.remove'),
            cancelLabel: t('artifacts.cancel'),
            destructive: true,
            onConfirm: () =>
              mutations.remove.mutate(artifact.artifact_id, {
                onSuccess: () => {
                  haptics.success();
                  toast.success(t('artifacts.removed'));
                },
                onError: () => {
                  haptics.warning();
                  toast.error(t('artifacts.actionFailed'));
                },
              }),
          });
          return;
        }
        default:
          return;
      }
    },
    [askAi, confirm, mutations.pin, mutations.remove, openActions, openArtifact, t, toast]
  );

  const isPending =
    availability.isLoading ||
    (wantsArtifacts && artifacts.isPending) ||
    (wantsApps && apps.isPending);
  const isFetching =
    (wantsArtifacts && artifacts.isFetching) || (wantsApps && apps.isFetching);
  const failed = (wantsArtifacts && artifacts.isError) || (wantsApps && apps.isError);
  const refetch = React.useCallback(async () => {
    await Promise.all([
      wantsArtifacts ? artifacts.refetch() : null,
      wantsApps ? apps.refetch() : null,
    ]);
  }, [apps, artifacts, wantsApps, wantsArtifacts]);

  // Previews run only for rows on screen, while this page is in front.
  const [slots] = React.useState(() => createPreviewSlots(libraryPreviewConcurrency()));
  const visibilityTracker = React.useMemo(() => new KeySetTracker(), []);
  const failedPreviewsTracker = React.useMemo(() => new KeySetTracker(), []);

  // FlatList refuses a changed `onViewableItemsChanged`: keep one function.
  const onViewableItemsChanged = React.useRef(
    ({ viewableItems }: { viewableItems: ListViewToken[] }) => {
      visibilityTracker.replace(viewableItems.map((entry) => entry.key));
    }
  ).current;

  const failPreview = React.useCallback(
    (key: string) => {
      failedPreviewsTracker.add(key);
    },
    [failedPreviewsTracker]
  );

  const refresh = React.useCallback(() => {
    failedPreviewsTracker.clear();
    return refetch();
  }, [failedPreviewsTracker, refetch]);

  // One source failed while the list still shows rows: one toast per failure streak.
  const artifactsFailed = wantsArtifacts && artifacts.isError;
  const appsFailed = wantsApps && apps.isError;
  const hasRows = items.length > 0 || childFolders.length > 0;
  const anySourceFailed = artifactsFailed || appsFailed;
  const toastedFailure = React.useRef(false);
  React.useEffect(() => {
    if (!anySourceFailed) {
      toastedFailure.current = false;
    } else if (focused && hasRows && !toastedFailure.current) {
      toastedFailure.current = true;
      toast.error(t('library.loadError'));
    }
  }, [anySourceFailed, focused, hasRows, t, toast]);

  const empty = artifactsEmptyState({ query: debouncedQuery, scope });
  const emptyLabel =
    items.length > 0 || childFolders.length > 0 || isPending || isFetching
      ? null
      : empty === 'no-match'
        ? t('library.emptyFiltered')
        : empty === 'scope-empty' || kind !== 'all'
          ? t('artifacts.scopeEmpty')
          : folderId
            ? t('artifacts.emptyFolder')
            : t('library.empty');

  const allowedKinds = React.useMemo(
    () =>
      LIBRARY_KINDS.filter(
        (value) => (available || value === 'all' || value === 'app') && (value !== 'canvas' || canvasOn)
      ),
    [available, canvasOn]
  );

  const kindOptions = React.useMemo<NativeSelectOption<LibraryKind>[]>(
    () =>
      allowedKinds.map((value) => ({
        value,
        label: t(`library.kind.${value}`),
        systemImage: KIND_SYMBOLS[value],
      })),
    [allowedKinds, t]
  );

  const chooseKind = React.useCallback((value: LibraryKind) => {
    haptics.selection();
    setKind(value);
    // Yours, Shared and Pinned are artifact scopes: Apps list under All only.
    if (value === 'app') setScope('all');
  }, []);

  const chooseScope = React.useCallback((value: ArtifactListScope) => {
    haptics.selection();
    setScope(value);
    if (value !== 'all') setKind((prev) => (prev === 'app' ? 'all' : prev));
  }, []);

  const chooseSort = React.useCallback((value: LibrarySort) => {
    haptics.selection();
    setSort(value);
  }, []);

  const kindLabel = t(`library.kind.${kind}`);
  const kindSelect = (
    <NativeSelect
      value={kind}
      options={kindOptions}
      onChange={chooseKind}
      accessibilityLabel={`${t('library.kindSection')}, ${kindLabel}`}
      ios={{ kind: 'label', title: kindLabel, systemImage: KIND_SYMBOLS[kind] }}
      renderTrigger={(open) => (
        <GlassButtons>
          <Button
            variant={glassy ? 'ghost' : 'secondary'}
            // `lg` beside the bottom search's 44pt circle; 40pt alone.
            size={bottomSearch ? 'lg' : 'default'}
            className="shrink rounded-full"
            onPress={() => {
              haptics.tap();
              open();
            }}
            accessibilityLabel={`${t('library.kindSection')}, ${kindLabel}`}>
            <Icon as={KIND_ICONS[kind]} size={16} className="text-foreground" />
            <Text numberOfLines={1}>{kindLabel}</Text>
            <Icon as={CaretDownIcon} size={12} className="text-muted-foreground" />
          </Button>
        </GlassButtons>
      )}
    />
  );

  // iOS Liquid Glass `···` pull-down menu (View mode + Filter submenu + Sort by submenu).
  const iosMenuItems = React.useMemo<NativeMenuItem[]>(() => {
    const filterItems: Extract<NativeMenuItem, { type: 'submenu' }>['items'] = [
      ...(available
        ? MENU_SCOPES.map((value) => ({
            type: 'action' as const,
            title: t(`artifacts.scope.${value}`),
            systemImage: SCOPE_SYMBOLS[value],
            checked: scope === value,
            onPress: () => chooseScope(value),
          }))
        : []),
      ...allowedKinds.map((value) => ({
        type: 'action' as const,
        title: value === 'all' ? t('library.allTypes', 'All types') : t(`library.kind.${value}`),
        systemImage: KIND_SYMBOLS[value],
        checked: kind === value,
        onPress: () => chooseKind(value),
      })),
    ];

    return [
      {
        type: 'section',
        items: [
          {
            type: 'action',
            title: t('library.view.grid', 'Grid'),
            systemImage: 'square.grid.2x2',
            checked: viewMode === 'grid',
            onPress: () => chooseViewMode('grid'),
          },
          {
            type: 'action',
            title: t('library.view.list', 'List'),
            systemImage: 'list.bullet',
            checked: viewMode === 'list',
            onPress: () => chooseViewMode('list'),
          },
        ],
      },
      {
        type: 'section',
        items: [
          {
            type: 'submenu',
            title: t('library.filter', 'Filter'),
            systemImage: 'line.3.horizontal.decrease',
            items: filterItems,
          },
          {
            type: 'submenu',
            title: t('library.sortBy', 'Sort by'),
            systemImage: 'arrow.up.arrow.down',
            items: LIBRARY_SORTS.map((value) => ({
              type: 'action' as const,
              title: t(`library.sort.${value}`, SORT_LABELS[value]),
              systemImage: SORT_SYMBOLS[value],
              checked: sort === value,
              onPress: () => chooseSort(value),
            })),
          },
        ],
      },
    ];
  }, [
    allowedKinds,
    available,
    chooseKind,
    chooseScope,
    chooseSort,
    chooseViewMode,
    kind,
    scope,
    sort,
    t,
    viewMode,
  ]);

  // Android / fallback top-right controls (full parity: View mode + Sort + Scope).
  const sortLabel = t(`library.sort.${sort}`, SORT_LABELS[sort]);
  const fallbackRightActions = React.useMemo(() => {
    const viewModeSelect = (
      <NativeSelect<LibraryViewMode>
        value={viewMode}
        options={[
          {
            value: 'grid',
            label: t('library.view.grid', 'Grid'),
            systemImage: 'square.grid.2x2',
          },
          {
            value: 'list',
            label: t('library.view.list', 'List'),
            systemImage: 'list.bullet',
          },
        ]}
        onChange={chooseViewMode}
        accessibilityLabel={`${t('library.viewSection', 'View')}, ${viewMode === 'grid' ? t('library.view.grid', 'Grid') : t('library.view.list', 'List')}`}
        ios={{
          kind: 'icon',
          systemImage: viewMode === 'grid' ? 'square.grid.2x2' : 'list.bullet',
        }}
        renderTrigger={(open) => (
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              open();
            }}
            accessibilityLabel={`${t('library.viewSection', 'View')}, ${viewMode === 'grid' ? t('library.view.grid', 'Grid') : t('library.view.list', 'List')}`}
            hitSlop={{ top: 10, bottom: 10 }}>
            <Icon
              as={viewMode === 'grid' ? SquaresFourIcon : ListIcon}
              size={HEADER_ICON_SIZE}
              className="text-foreground"
            />
          </Button>
        )}
      />
    );

    const sortSelect = (
      <NativeSelect
        value={sort}
        options={LIBRARY_SORTS.map((value) => ({
          value,
          label: t(`library.sort.${value}`, SORT_LABELS[value]),
          systemImage: SORT_SYMBOLS[value],
        }))}
        onChange={chooseSort}
        accessibilityLabel={`${t('library.sortSection', 'Sort')}, ${sortLabel}`}
        ios={{ kind: 'icon', systemImage: 'arrow.up.arrow.down' }}
        renderTrigger={(open) => (
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              open();
            }}
            accessibilityLabel={`${t('library.sortSection', 'Sort')}, ${sortLabel}`}
            hitSlop={{ top: 10, bottom: 10 }}>
            <Icon as={CaretUpDownIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
        )}
      />
    );

    const scopeSelect =
      available && kind !== 'app' ? (
        <NativeSelect
          value={scope}
          options={MENU_SCOPES.map((value) => ({
            value,
            label: t(`artifacts.scope.${value}`),
          }))}
          onChange={chooseScope}
          accessibilityLabel={`${t('library.showSection')}, ${t(`artifacts.scope.${scope}`)}`}
          ios={{ kind: 'icon', systemImage: 'ellipsis' }}
          renderTrigger={(open) => (
            <Button
              variant="ghost"
              size={HEADER_BUTTON_SIZE}
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                open();
              }}
              accessibilityLabel={`${t('library.showSection')}, ${t(`artifacts.scope.${scope}`)}`}
              hitSlop={{ top: 10, bottom: 10 }}>
              <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
            </Button>
          )}
        />
      ) : null;

    return (
      <>
        {viewModeSelect}
        {sortSelect}
        {scopeSelect}
      </>
    );
  }, [available, chooseScope, chooseSort, chooseViewMode, kind, scope, sort, sortLabel, t, viewMode]);

  const headerRightActions = NATIVE_MENU_AVAILABLE ? (
    <NativeMenuButton
      systemImage="ellipsis"
      accessibilityLabel={t('library.options', 'Library options')}
      menuOrder="fixed"
      items={iosMenuItems}
    />
  ) : (
    fallbackRightActions
  );

  // Active filter pill under the large title (one tap clears filters).
  const filterSummary = [
    scope !== 'all' ? t(`artifacts.scope.${scope}`) : null,
    kind !== 'all' && bottomSearch && query.length > 0 ? kindLabel : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const resetFilters = React.useCallback(() => {
    haptics.selection();
    setScope('all');
    setKind('all');
  }, []);

  const pageTitle = currentFolder?.name ?? t('library.title');
  const itemCount = items.length;
  const appSingularLabel = t('library.kind.appSingular', { defaultValue: 'App' });
  const moreLabel = t('artifacts.more');

  const renderItem = React.useCallback(
    (item: LibraryItem, index: number) => {
      const key = itemKey(item);
      if (viewMode === 'grid') {
        if (item.type === 'app') {
          return (
            <LibraryAppCard
              app={item.app}
              projectId={projectId}
              itemKey={key}
              timestamp={sort === 'created' ? item.app.created_at : item.app.updated_at}
              kindLabel={appSingularLabel}
              focused={focused}
              visibilityTracker={visibilityTracker}
              failedTracker={failedPreviewsTracker}
              openingTracker={openingAppsTracker}
              slots={slots}
              onFail={failPreview}
              onOpen={openOneApp}
              onContextAction={handleAppContextAction}
              longPressLabel={moreLabel}
            />
          );
        }
        return (
          <LibraryArtifactCard
            artifact={item.artifact}
            itemKey={key}
            timestamp={sort === 'created' ? item.artifact.created_at : item.artifact.updated_at}
            kindLabel={artifactKindLabel(item.artifact, t)}
            focused={focused}
            hasFolders={hasAnyFolders}
            visibilityTracker={visibilityTracker}
            failedTracker={failedPreviewsTracker}
            slots={slots}
            onFail={failPreview}
            onOpen={openArtifact}
            onActions={openActions}
            onContextAction={handleContextAction}
            longPressLabel={moreLabel}
          />
        );
      }

      // Compact grouped list view.
      if (item.type === 'app') {
        return (
          <LibraryAppListRow
            app={item.app}
            projectId={projectId}
            itemKey={key}
            index={index}
            count={itemCount}
            timestamp={sort === 'created' ? item.app.created_at : item.app.updated_at}
            kindLabel={appSingularLabel}
            focused={focused}
            visibilityTracker={visibilityTracker}
            failedTracker={failedPreviewsTracker}
            openingTracker={openingAppsTracker}
            slots={slots}
            onFail={failPreview}
            onOpen={openOneApp}
            onContextAction={handleAppContextAction}
            longPressLabel={moreLabel}
          />
        );
      }
      return (
        <LibraryArtifactListRow
          artifact={item.artifact}
          itemKey={key}
          index={index}
          count={itemCount}
          timestamp={sort === 'created' ? item.artifact.created_at : item.artifact.updated_at}
          kindLabel={artifactKindLabel(item.artifact, t)}
          focused={focused}
          hasFolders={hasAnyFolders}
          visibilityTracker={visibilityTracker}
          failedTracker={failedPreviewsTracker}
          slots={slots}
          onFail={failPreview}
          onOpen={openArtifact}
          onActions={openActions}
          onContextAction={handleContextAction}
          longPressLabel={moreLabel}
        />
      );
    },
    [
      appSingularLabel,
      failPreview,
      failedPreviewsTracker,
      focused,
      handleAppContextAction,
      handleContextAction,
      hasAnyFolders,
      itemCount,
      moreLabel,
      openActions,
      openArtifact,
      openOneApp,
      openingAppsTracker,
      projectId,
      slots,
      sort,
      t,
      viewMode,
      visibilityTracker,
    ]
  );

  const folderChipBorderColor = withAlpha(palette.border, 0.7);
  const listHeader = React.useMemo(
    () => (
      <View>
        <CollapsibleLargeTitle title={pageTitle} scrollY={scrollY} />
        {bottomSearch ? null : (
          <SearchListHeader
            value={query}
            onChangeText={setQuery}
            placeholder={t('library.search')}
            inputProps={{ accessibilityLabel: t('library.search'), returnKeyType: 'search' }}
          />
        )}
        {filterSummary ? (
          <View className="flex-row px-4 pb-2.5">
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={resetFilters}
              accessibilityLabel={filterSummary}
              accessibilityHint={t('library.clearFilter', { defaultValue: 'Shows everything again' })}>
              <Text maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}>{filterSummary}</Text>
              <Icon as={XIcon} size={14} className="text-muted-foreground" />
            </Button>
          </View>
        ) : null}
        {childFolders.length > 0 ? (
          <FolderChipsStrip
            folders={childFolders}
            isDark={isDark}
            borderColor={folderChipBorderColor}
            onOpenFolder={openFolder}
          />
        ) : null}
      </View>
    ),
    [
      bottomSearch,
      childFolders,
      filterSummary,
      folderChipBorderColor,
      isDark,
      openFolder,
      pageTitle,
      query,
      resetFilters,
      scrollY,
      t,
    ]
  );

  return (
    <View style={{ flex: 1, backgroundColor: background }}>
      <CollapsibleLargeHeader
        title={pageTitle}
        scrollY={scrollY}
        onOpenDrawer={onOpenDrawer}
        onBack={folderId ? goUp : undefined}
        rightActions={headerRightActions}
      />

      <PageList<LibraryItem>
        // `isPending`, not `isLoading`: offline, a paused first read is not an empty list.
        isLoading={isPending && !hasRows}
        errorMessage={failed && !hasRows ? t('library.loadError') : null}
        onRetry={() => void refetch()}
        onRefresh={refresh}
        emptyLabel={emptyLabel}
        header={listHeader}
        scrollY={scrollY}
        topInset={headerInset}
        bottomInset={bottomSearch ? bottomSearchInset : pinnedBarInset}
        data={items}
        keyExtractor={itemKey}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={VIEWABILITY}
        renderItem={renderItem}
      />

      {/* The filter pill, bottom left. iOS: in the bottom search bar, beside
          the search circle. Android: alone in the pinned bar. */}
      {bottomSearch ? (
        <BottomSearchBar
          value={query}
          onChangeText={setQuery}
          placeholder={t('library.search')}
          searchLabel={t('library.search')}
          trailing={kindSelect}
          background={background}
        />
      ) : (
        <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={background} className="px-4">
          {kindSelect}
        </PinnedBar>
      )}

      <ArtifactActionsSheet ref={actionsRef} projectId={projectId} onAskAi={askAi} />
      {dialog}
    </View>
  );
}

function artifactKindLabel(
  artifact: Artifact,
  t: (key: string, options?: { defaultValue?: string }) => string
): string {
  const kind = artifactKind(artifact);
  return t(`library.kind.${kind}`, { defaultValue: kind });
}

function usePressScale(targetScale: number, enabled = true) {
  const reducedMotion = useReduceMotion() ?? false;
  const scale = useSharedValue(1);

  const onPressIn = React.useCallback(() => {
    if (!enabled || reducedMotion) return;
    scale.value = withTiming(targetScale, { duration: PRESS_IN_MS, easing: PRESS_EASING });
  }, [enabled, reducedMotion, scale, targetScale]);

  const onPressOut = React.useCallback(() => {
    if (!enabled || reducedMotion) return;
    scale.value = withTiming(1, { duration: PRESS_OUT_MS, easing: PRESS_EASING });
  }, [enabled, reducedMotion, scale]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: enabled ? [{ scale: scale.value }] : [],
  }));

  return { animatedStyle, onPressIn, onPressOut };
}

function useAppContextMenuActions(app: App): NativeContextMenuAction[] {
  const { t } = useTranslation();
  const hasUrl = Boolean(app.external_url || app.url);
  return React.useMemo<NativeContextMenuAction[]>(() => {
    const actions: NativeContextMenuAction[] = [
      {
        id: 'open',
        title: t('artifacts.openInBrowser'),
        systemImage: 'safari',
        section: 0,
      },
    ];
    if (hasUrl) {
      actions.push(
        {
          id: 'copy-url',
          title: t('library.copyUrl', { defaultValue: 'Copy URL' }),
          systemImage: 'doc.on.doc',
          section: 0,
        },
        {
          id: 'share',
          title: t('artifacts.shareLink'),
          systemImage: 'square.and.arrow.up',
          section: 0,
        }
      );
    }
    return actions;
  }, [hasUrl, t]);
}

function AppContextMenuWrapper({
  app,
  denied,
  previewCornerRadius,
  menuRef,
  onContextAction,
  children,
}: {
  app: App;
  denied: boolean;
  previewCornerRadius: number;
  menuRef: React.RefObject<TriggerRef | null>;
  onContextAction: (app: App, actionId: string) => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const actions = useAppContextMenuActions(app);
  const hasUrl = Boolean(app.external_url || app.url);
  const handleNativeAction = React.useCallback(
    (event: { nativeEvent: { id: string } }) => {
      onContextAction(app, event.nativeEvent.id);
    },
    [app, onContextAction]
  );

  if (denied) return <>{children}</>;

  if (NativeContextMenu) {
    return (
      <NativeContextMenu
        actions={actions}
        previewCornerRadius={previewCornerRadius}
        onPressAction={handleNativeAction}>
        {children}
      </NativeContextMenu>
    );
  }

  return (
    <ContextMenu relativeTo="trigger">
      <ContextMenuTrigger ref={menuRef} asChild>
        <View>{children}</View>
      </ContextMenuTrigger>
      <ContextMenuContent side="bottom" align="end" sideOffset={6} className="min-w-48">
        <ContextMenuItem onPress={() => onContextAction(app, 'open')}>
          <Icon as={ArrowSquareOutIcon} size={16} className="text-foreground" />
          <Text>{t('artifacts.openInBrowser')}</Text>
        </ContextMenuItem>
        {hasUrl ? (
          <>
            <ContextMenuItem onPress={() => onContextAction(app, 'copy-url')}>
              <Icon as={CopyIcon} size={16} className="text-foreground" />
              <Text>{t('library.copyUrl', { defaultValue: 'Copy URL' })}</Text>
            </ContextMenuItem>
            <ContextMenuItem onPress={() => onContextAction(app, 'share')}>
              <Icon as={ShareNetworkIcon} size={16} className="text-foreground" />
              <Text>{t('artifacts.shareLink')}</Text>
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function useArtifactContextMenuActions(
  artifact: Artifact,
  hasFolders: boolean
): NativeContextMenuAction[] {
  const { t } = useTranslation();
  return React.useMemo<NativeContextMenuAction[]>(() => {
    const primary: NativeContextMenuAction[] = [
      {
        id: 'open',
        title: t('artifacts.open', { defaultValue: 'Open' }),
        systemImage: 'arrow.up.left.and.arrow.down.right',
        section: 0,
      },
      {
        id: 'ask-ai',
        title: t('artifacts.askAgent'),
        systemImage: 'sparkles',
        section: 0,
      },
      {
        id: 'pin',
        title: t(artifact.pinned ? 'artifacts.unpin' : 'artifacts.pin'),
        systemImage: artifact.pinned ? 'pin.slash' : 'pin',
        section: 0,
      },
      {
        id: 'share',
        title: t('artifacts.shareLink'),
        systemImage: 'square.and.arrow.up',
        section: 0,
      },
    ];
    if (artifact.can_manage) {
      primary.push({
        id: 'rename',
        title: t('artifacts.rename'),
        systemImage: 'pencil',
        section: 0,
      });
      if (hasFolders) {
        primary.push({
          id: 'move',
          title: t('artifacts.moveToFolder'),
          systemImage: 'folder',
          section: 0,
        });
      }
      primary.push({
        id: 'remove',
        title: t('artifacts.remove'),
        systemImage: 'xmark.circle',
        destructive: true,
        section: 1,
      });
    }
    return primary;
  }, [artifact.can_manage, artifact.pinned, hasFolders, t]);
}

type MeasurableView = React.ComponentRef<typeof View>;

function measureTransition(
  ref: React.RefObject<MeasurableView | null>,
  sourceRadius: number,
  snapshotUri: unknown,
  deliver: (transition: ArtifactViewerTransition) => void
) {
  const node = ref.current;
  if (node && typeof node.measureInWindow === 'function') {
    node.measureInWindow((x, y, width, height) => {
      if (width > 0 && height > 0) {
        deliver({ sourceRect: { x, y, width, height }, sourceRadius, snapshotUri });
      } else {
        deliver({ snapshotUri });
      }
    });
    return;
  }
  deliver({ snapshotUri });
}

// ─── Horizontal Folder Chips Strip ───────────────────────────────────────────

const FolderChipsStrip = React.memo(function FolderChipsStrip({
  folders,
  isDark,
  borderColor,
  onOpenFolder,
}: {
  folders: ArtifactFolder[];
  isDark: boolean;
  borderColor: string;
  onOpenFolder: (folderId: string) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.folderStripContent}
      className="pb-3.5 pt-0.5">
      {folders.map((folder) => (
        <FolderChip
          key={folder.folder_id}
          folder={folder}
          isDark={isDark}
          borderColor={borderColor}
          onPress={onOpenFolder}
        />
      ))}
    </ScrollView>
  );
});

const FolderChip = React.memo(function FolderChip({
  folder,
  isDark,
  borderColor,
  onPress,
}: {
  folder: ArtifactFolder;
  isDark: boolean;
  borderColor: string;
  onPress: (folderId: string) => void;
}) {
  const { animatedStyle, onPressIn, onPressOut } = usePressScale(0.97);
  const handlePress = React.useCallback(() => onPress(folder.folder_id), [folder.folder_id, onPress]);

  return (
    <Animated.View style={animatedStyle}>
      <Pressable
        onPress={handlePress}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        hitSlop={{ top: 4, bottom: 4 }}
        accessibilityRole="button"
        accessibilityLabel={folder.name}
        className="flex-row items-center gap-2 bg-popover px-3.5 py-2"
        style={[
          styles.folderChip,
          {
            borderColor,
            ...(isDark ? null : styles.chipShadowLight),
          },
        ]}>
        <ArtifactFolderGlyph folder={folder} size={16} />
        <Text
          numberOfLines={1}
          className="font-roobert-medium text-foreground"
          style={styles.folderChipLabel}>
          {folder.name}
        </Text>
      </Pressable>
    </Animated.View>
  );
});

// ─── Editorial Preview Grid Cards ────────────────────────────────────────────

const LibraryArtifactCard = React.memo(function LibraryArtifactCard({
  artifact,
  itemKey: key,
  timestamp,
  kindLabel,
  focused,
  hasFolders,
  visibilityTracker,
  failedTracker,
  slots,
  onFail,
  onOpen,
  onActions,
  onContextAction,
  longPressLabel,
}: {
  artifact: Artifact;
  itemKey: string;
  timestamp: string;
  kindLabel: string;
  focused: boolean;
  hasFolders: boolean;
  visibilityTracker: KeySetTracker;
  failedTracker: KeySetTracker;
  slots: PreviewSlots;
  onFail: (key: string) => void;
  onOpen: (artifact: Artifact, transition?: ArtifactViewerTransition) => void;
  onActions: (artifact: Artifact) => void;
  onContextAction: (
    artifact: Artifact,
    actionId: string,
    transition?: ArtifactViewerTransition
  ) => void;
  longPressLabel: string;
}) {
  const tone = useTone();
  const { t } = useTranslation();
  const isDark = tone === 'dark';
  const palette = THEME[tone];
  const cardRef = React.useRef<MeasurableView>(null);
  const isVisible = useTrackedKey(visibilityTracker, key);
  const previewKeyStr = artifactPreviewKey(artifact);
  const isFailed = useTrackedKey(failedTracker, previewKeyStr);
  // Disable inner scale while iOS UIContextMenuInteraction owns hold feedback
  // so its native lift preview never fights a 0.98 inner scale or gets stuck.
  const { animatedStyle, onPressIn, onPressOut } = usePressScale(0.98, !NativeContextMenu);
  const menuActions = useArtifactContextMenuActions(artifact, hasFolders);

  const handlePress = React.useCallback(() => {
    const snapshot = getCachedLibrarySnapshot(previewKeyStr, tone);
    measureTransition(cardRef, 24, snapshot, (transition) => onOpen(artifact, transition));
  }, [artifact, onOpen, previewKeyStr, tone]);

  const handleLongPress = React.useCallback(() => {
    onActions(artifact);
  }, [artifact, onActions]);

  const handleNativeMenuAction = React.useCallback(
    (event: { nativeEvent: { id: string } }) => {
      const actionId = event.nativeEvent.id;
      if (actionId === 'open') {
        const snapshot = getCachedLibrarySnapshot(previewKeyStr, tone);
        measureTransition(cardRef, 24, snapshot, (transition) =>
          onContextAction(artifact, actionId, transition)
        );
        return;
      }
      onContextAction(artifact, actionId);
    },
    [artifact, onContextAction, previewKeyStr, tone]
  );

  const relative = formatRelativeTime(timestamp);
  const published = artifact.visibility === 'public';
  const spoken = [
    artifact.title,
    kindLabel,
    relative,
    artifact.pinned && t('artifacts.pinned'),
    published && t('artifacts.public'),
  ];
  const cardContent = (
    <Animated.View style={animatedStyle}>
      <View
        ref={cardRef}
        collapsable={false}
        className="bg-popover"
        style={[
          styles.gridCard,
          {
            borderColor: palette.border,
            ...(isDark ? null : styles.cardShadowLight),
          },
        ]}>
        <Pressable
          testID="library-item"
          onPress={handlePress}
          onLongPress={NativeContextMenu ? undefined : handleLongPress}
          onPressIn={onPressIn}
          onPressOut={onPressOut}
          accessibilityRole="button"
          accessibilityLabel={spoken.filter(Boolean).join(', ')}
          accessibilityActions={
            NativeContextMenu ? undefined : [{ name: 'longpress', label: longPressLabel }]
          }
          onAccessibilityAction={
            NativeContextMenu
              ? undefined
              : (event) => {
                  if (event.nativeEvent.actionName === 'longpress') handleLongPress();
                }
          }>
          <ArtifactThumbnail
            artifact={artifact}
            icon={artifactIcon(artifact)}
            variant="card"
            live={focused && isVisible}
            failed={isFailed}
            slots={slots}
            onFail={onFail}
          />
          <View className="px-1.5 pb-0.5 pt-2.5">
            <Text
              numberOfLines={1}
              className="font-roobert-medium text-foreground"
              style={styles.cardTitle}>
              {artifact.title}
            </Text>
            <View className="mt-0.5 flex-row items-center gap-1.5">
              {artifact.pinned ? (
                <Icon as={PushPinIcon} size={12} className="text-muted-foreground" />
              ) : null}
              <Text
                numberOfLines={1}
                className="font-roobert text-muted-foreground"
                style={styles.cardMeta}>
                {kindLabel} · {relative}
              </Text>
              {published ? (
                <Icon as={GlobeIcon} size={12} className="text-muted-foreground" />
              ) : null}
            </View>
          </View>
        </Pressable>
      </View>
    </Animated.View>
  );

  return (
    <View className="mx-4 mb-3.5">
      {NativeContextMenu ? (
        <NativeContextMenu
          actions={menuActions}
          previewCornerRadius={24}
          onPressAction={handleNativeMenuAction}>
          {cardContent}
        </NativeContextMenu>
      ) : (
        cardContent
      )}
      {/* Beside the card's button, not inside it, so a screen reader reaches both. */}
      <Button
        variant="ghost"
        size="icon"
        // 8pt inside the preview's corner; the page colour reads on any preview.
        className="absolute right-5 top-5 rounded-full border border-border bg-background"
        onPress={handleLongPress}
        accessibilityLabel={t('artifacts.actionsFor', { name: artifact.title })}>
        <Icon as={DotsThreeIcon} size={20} className="text-foreground" />
      </Button>
    </View>
  );
});

const LibraryAppCard = React.memo(function LibraryAppCard({
  app,
  projectId,
  itemKey: key,
  timestamp,
  kindLabel,
  focused,
  visibilityTracker,
  failedTracker,
  openingTracker,
  slots,
  onFail,
  onOpen,
  onContextAction,
  longPressLabel,
}: {
  app: App;
  projectId: string;
  itemKey: string;
  timestamp: string;
  kindLabel: string;
  focused: boolean;
  visibilityTracker: KeySetTracker;
  failedTracker: KeySetTracker;
  openingTracker: KeySetTracker;
  slots: PreviewSlots;
  onFail: (key: string) => void;
  onOpen: (app: App) => void;
  onContextAction: (app: App, actionId: string) => void;
  longPressLabel: string;
}) {
  const tone = useTone();
  const isDark = tone === 'dark';
  const palette = THEME[tone];
  const menuRef = React.useRef<TriggerRef>(null);
  const isVisible = useTrackedKey(visibilityTracker, key);
  const isFailed = useTrackedKey(failedTracker, previewKey(app));
  const opening = useTrackedKey(openingTracker, app.app_id);

  const denied = app.viewer_can_access === false;
  const { animatedStyle, onPressIn, onPressOut } = usePressScale(0.98, !NativeContextMenu || denied);
  const status = appStatus(app);
  const detail = denied
    ? 'No access'
    : status === 'Running' || app.external_url
      ? formatRelativeTime(timestamp)
      : status;
  const handlePress = React.useCallback(() => onOpen(app), [app, onOpen]);
  const handleLongPress = React.useCallback(() => {
    if (denied) return;
    haptics.medium();
    menuRef.current?.open();
  }, [denied]);

  const cardContent = (
    <Animated.View style={animatedStyle}>
      <View
        className="bg-popover"
        style={[
          styles.gridCard,
          {
            borderColor: palette.border,
            opacity: denied ? 0.65 : 1,
            ...(isDark ? null : styles.cardShadowLight),
          },
        ]}>
        <Pressable
          testID="library-item"
          disabled={denied}
          onPress={handlePress}
          onLongPress={NativeContextMenu || denied ? undefined : handleLongPress}
          onPressIn={onPressIn}
          onPressOut={onPressOut}
          accessibilityRole="button"
          accessibilityState={{ disabled: denied }}
          accessibilityLabel={`${app.name}, ${kindLabel}, ${detail}`}
          accessibilityActions={
            NativeContextMenu || denied ? undefined : [{ name: 'longpress', label: longPressLabel }]
          }
          onAccessibilityAction={
            NativeContextMenu || denied
              ? undefined
              : (event) => {
                  if (event.nativeEvent.actionName === 'longpress') handleLongPress();
                }
          }>
          <AppThumbnail
            app={app}
            projectId={projectId}
            icon={AppWindowIcon}
            variant="card"
            live={focused && isVisible}
            failed={isFailed}
            slots={slots}
            onFail={onFail}
          />
          <View className="flex-row items-center justify-between gap-2 px-1.5 pb-0.5 pt-2.5">
            <View className="min-w-0 flex-1">
              <Text
                numberOfLines={1}
                className="font-roobert-medium text-foreground"
                style={styles.cardTitle}>
                {app.name}
              </Text>
              <Text
                numberOfLines={1}
                className="mt-0.5 font-roobert text-muted-foreground"
                style={styles.cardMeta}>
                {kindLabel} · {detail}
              </Text>
            </View>
            {opening ? (
              <KortixLoader size="small" />
            ) : !denied ? (
              <Icon as={ArrowUpRightIcon} size={16} className="text-muted-foreground" />
            ) : null}
          </View>
        </Pressable>
      </View>
    </Animated.View>
  );

  return (
    <View className="mx-4 mb-3.5">
      <AppContextMenuWrapper
        app={app}
        denied={denied}
        previewCornerRadius={24}
        menuRef={menuRef}
        onContextAction={onContextAction}>
        {cardContent}
      </AppContextMenuWrapper>
    </View>
  );
});

// ─── Compact Grouped List Rows ───────────────────────────────────────────────

const LibraryArtifactListRow = React.memo(function LibraryArtifactListRow({
  artifact,
  itemKey: key,
  index,
  count,
  timestamp,
  kindLabel,
  focused,
  hasFolders,
  visibilityTracker,
  failedTracker,
  slots,
  onFail,
  onOpen,
  onActions,
  onContextAction,
  longPressLabel,
}: {
  artifact: Artifact;
  itemKey: string;
  index: number;
  count: number;
  timestamp: string;
  kindLabel: string;
  focused: boolean;
  hasFolders: boolean;
  visibilityTracker: KeySetTracker;
  failedTracker: KeySetTracker;
  slots: PreviewSlots;
  onFail: (key: string) => void;
  onOpen: (artifact: Artifact, transition?: ArtifactViewerTransition) => void;
  onActions: (artifact: Artifact) => void;
  onContextAction: (
    artifact: Artifact,
    actionId: string,
    transition?: ArtifactViewerTransition
  ) => void;
  longPressLabel: string;
}) {
  const tone = useTone();
  const palette = THEME[tone];
  const rowRef = React.useRef<MeasurableView>(null);
  const isVisible = useTrackedKey(visibilityTracker, key);
  const previewKeyStr = artifactPreviewKey(artifact);
  const isFailed = useTrackedKey(failedTracker, previewKeyStr);
  const menuActions = useArtifactContextMenuActions(artifact, hasFolders);

  const handlePress = React.useCallback(() => {
    const snapshot = getCachedLibrarySnapshot(previewKeyStr, tone);
    measureTransition(rowRef, 14, snapshot, (transition) => onOpen(artifact, transition));
  }, [artifact, onOpen, previewKeyStr, tone]);

  const handleLongPress = React.useCallback(() => {
    onActions(artifact);
  }, [artifact, onActions]);

  const handleNativeMenuAction = React.useCallback(
    (event: { nativeEvent: { id: string } }) => {
      const actionId = event.nativeEvent.id;
      if (actionId === 'open') {
        const snapshot = getCachedLibrarySnapshot(previewKeyStr, tone);
        measureTransition(rowRef, 14, snapshot, (transition) =>
          onContextAction(artifact, actionId, transition)
        );
        return;
      }
      onContextAction(artifact, actionId);
    },
    [artifact, onContextAction, previewKeyStr, tone]
  );

  const first = index === 0;
  const last = index === count - 1;
  const relative = formatRelativeTime(timestamp);
  const previewRadius = first || last ? 24 : 0;

  const rowBody = (
    <View ref={rowRef} collapsable={false} className="bg-popover">
      <PressableSurface
        testID="library-item"
        onPress={handlePress}
        onLongPress={NativeContextMenu ? undefined : handleLongPress}
        accessibilityRole="button"
        accessibilityLabel={`${artifact.title}, ${kindLabel}, ${relative}`}
        accessibilityActions={
          NativeContextMenu ? undefined : [{ name: 'longpress', label: longPressLabel }]
        }
        onAccessibilityAction={
          NativeContextMenu
            ? undefined
            : (event) => {
                if (event.nativeEvent.actionName === 'longpress') handleLongPress();
              }
        }
        style={({ pressed }) => [
          styles.listRowInner,
          pressed ? { backgroundColor: palette.hover } : null,
        ]}>
        <ArtifactThumbnail
          artifact={artifact}
          icon={artifactIcon(artifact)}
          variant="row"
          live={focused && isVisible}
          failed={isFailed}
          slots={slots}
          onFail={onFail}
        />
        <View className="min-w-0 flex-1">
          <Text
            numberOfLines={1}
            className="font-roobert-medium text-foreground"
            style={styles.listRowTitle}>
            {artifact.title}
          </Text>
          <View className="mt-0.5 flex-row items-center gap-1">
            {artifact.pinned ? (
              <Icon as={PushPinIcon} size={12} className="text-muted-foreground" />
            ) : null}
            <Text
              numberOfLines={1}
              className="font-roobert text-muted-foreground"
              style={styles.cardMeta}>
              {kindLabel} · {relative}
            </Text>
          </View>
        </View>
        <Icon as={CaretRightIcon} size={16} className="text-muted-foreground" />
      </PressableSurface>
    </View>
  );

  return (
    <View
      className="mx-4 overflow-hidden bg-popover"
      style={[
        styles.listGroupItem,
        {
          borderColor: palette.border,
          borderTopLeftRadius: first ? 24 : 0,
          borderTopRightRadius: first ? 24 : 0,
          borderBottomLeftRadius: last ? 24 : 0,
          borderBottomRightRadius: last ? 24 : 0,
          borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
          borderBottomWidth: last ? StyleSheet.hairlineWidth : 0,
        },
      ]}>
      {NativeContextMenu ? (
        <NativeContextMenu
          actions={menuActions}
          previewCornerRadius={previewRadius}
          onPressAction={handleNativeMenuAction}>
          {rowBody}
        </NativeContextMenu>
      ) : (
        rowBody
      )}
      {!first ? (
        <View
          pointerEvents="none"
          className="bg-border"
          style={styles.listSeparator}
        />
      ) : null}
    </View>
  );
});

const LibraryAppListRow = React.memo(function LibraryAppListRow({
  app,
  projectId,
  itemKey: key,
  index,
  count,
  timestamp,
  kindLabel,
  focused,
  visibilityTracker,
  failedTracker,
  openingTracker,
  slots,
  onFail,
  onOpen,
  onContextAction,
  longPressLabel,
}: {
  app: App;
  projectId: string;
  itemKey: string;
  index: number;
  count: number;
  timestamp: string;
  kindLabel: string;
  focused: boolean;
  visibilityTracker: KeySetTracker;
  failedTracker: KeySetTracker;
  openingTracker: KeySetTracker;
  slots: PreviewSlots;
  onFail: (key: string) => void;
  onOpen: (app: App) => void;
  onContextAction: (app: App, actionId: string) => void;
  longPressLabel: string;
}) {
  const tone = useTone();
  const palette = THEME[tone];
  const menuRef = React.useRef<TriggerRef>(null);
  const isVisible = useTrackedKey(visibilityTracker, key);
  const isFailed = useTrackedKey(failedTracker, previewKey(app));
  const opening = useTrackedKey(openingTracker, app.app_id);

  const denied = app.viewer_can_access === false;
  const status = appStatus(app);
  const detail = denied
    ? 'No access'
    : status === 'Running' || app.external_url
      ? formatRelativeTime(timestamp)
      : status;
  const handlePress = React.useCallback(() => onOpen(app), [app, onOpen]);
  const handleLongPress = React.useCallback(() => {
    if (denied) return;
    haptics.medium();
    menuRef.current?.open();
  }, [denied]);

  const first = index === 0;
  const last = index === count - 1;
  const previewRadius = first || last ? 24 : 0;

  const rowBody = (
    <View className="bg-popover">
      <PressableSurface
        testID="library-item"
        disabled={denied}
        onPress={handlePress}
        onLongPress={NativeContextMenu || denied ? undefined : handleLongPress}
        accessibilityRole="button"
        accessibilityState={{ disabled: denied }}
        accessibilityLabel={`${app.name}, ${kindLabel}, ${detail}`}
        accessibilityActions={
          NativeContextMenu || denied ? undefined : [{ name: 'longpress', label: longPressLabel }]
        }
        onAccessibilityAction={
          NativeContextMenu || denied
            ? undefined
            : (event) => {
                if (event.nativeEvent.actionName === 'longpress') handleLongPress();
              }
        }
        style={({ pressed }) => [
          styles.listRowInner,
          denied ? { opacity: 0.6 } : null,
          pressed ? { backgroundColor: palette.hover } : null,
        ]}>
        <AppThumbnail
          app={app}
          projectId={projectId}
          icon={AppWindowIcon}
          variant="row"
          live={focused && isVisible}
          failed={isFailed}
          slots={slots}
          onFail={onFail}
        />
        <View className="min-w-0 flex-1">
          <Text
            numberOfLines={1}
            className="font-roobert-medium text-foreground"
            style={styles.listRowTitle}>
            {app.name}
          </Text>
          <Text
            numberOfLines={1}
            className="mt-0.5 font-roobert text-muted-foreground"
            style={styles.cardMeta}>
            {kindLabel} · {detail}
          </Text>
        </View>
        {opening ? (
          <KortixLoader size="small" />
        ) : !denied ? (
          <Icon as={ArrowUpRightIcon} size={16} className="text-muted-foreground" />
        ) : null}
      </PressableSurface>
    </View>
  );

  return (
    <View
      className="mx-4 overflow-hidden bg-popover"
      style={[
        styles.listGroupItem,
        {
          borderColor: palette.border,
          borderTopLeftRadius: first ? 24 : 0,
          borderTopRightRadius: first ? 24 : 0,
          borderBottomLeftRadius: last ? 24 : 0,
          borderBottomRightRadius: last ? 24 : 0,
          borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
          borderBottomWidth: last ? StyleSheet.hairlineWidth : 0,
        },
      ]}>
      <AppContextMenuWrapper
        app={app}
        denied={denied}
        previewCornerRadius={previewRadius}
        menuRef={menuRef}
        onContextAction={onContextAction}>
        {rowBody}
      </AppContextMenuWrapper>
      {!first ? (
        <View
          pointerEvents="none"
          className="bg-border"
          style={styles.listSeparator}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  folderStripContent: {
    paddingHorizontal: 16,
    gap: 8,
  },
  folderChip: {
    minHeight: 38,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  folderChipLabel: {
    fontSize: 14.5,
    lineHeight: 19,
    letterSpacing: -0.1,
  },
  chipShadowLight: {
    shadowColor: THEME.light.foreground,
    shadowOpacity: 0.04,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    // Android scrolling chips use their hairline border instead of per-chip software elevation.
    elevation: 0,
  },
  gridCard: {
    borderRadius: 24,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  cardShadowLight: {
    shadowColor: THEME.light.foreground,
    shadowOpacity: 0.055,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    // Android scrolling grid cards use their hairline border instead of per-card software elevation.
    elevation: 0,
  },
  cardTitle: {
    fontSize: 15.5,
    lineHeight: 21,
    letterSpacing: -0.15,
  },
  cardMeta: {
    fontSize: 13,
    lineHeight: 18,
    fontVariant: ['tabular-nums'],
  },
  listGroupItem: {
    borderCurve: 'continuous',
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  listRowInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    minHeight: 62,
  },
  listRowTitle: {
    fontSize: 15.5,
    lineHeight: 20,
    letterSpacing: -0.15,
  },
  listSeparator: {
    position: 'absolute',
    top: 0,
    left: LIST_SEPARATOR_INSET,
    right: 16,
    height: StyleSheet.hairlineWidth,
  },
});
