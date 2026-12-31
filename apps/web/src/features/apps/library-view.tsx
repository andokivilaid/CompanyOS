'use client';

import {
  ApiError,
  type App,
  type Artifact,
  type ArtifactFolder,
  type ArtifactListScope,
} from '@kortix/sdk';
import {
  useArtifactFolders,
  useArtifactMutations,
  useArtifacts,
  useFeatureFlag,
  useProjectConfig,
  useProjectTriggers,
  type useWorkspaceApps,
} from '@kortix/sdk/react';
import { cn, uiRoutes } from '@kortix/ui';
import { cardPreviewApp, gridApps, hiddenApps } from '@kortix/ui/apps';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { Hint } from '@kortix/ui/hint';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '@kortix/ui/input-group';
import Loading from '@kortix/ui/loading';
import { useUiViewerId } from '@kortix/ui/providers/ui-provider';
import { useLoadReveal } from '@kortix/ui/load-reveal';
import { useStoredSort } from '@kortix/ui/sort-menu';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import { errorToast } from '@kortix/ui/toast';
import {
  ALL_SPACES,
  PROJECT_ACTIONS,
  ProjectPageHeader,
  SidebarToggle,
  SpaceFilterTabs,
  spaceFilterLabel,
  spaceScope,
  useProjectCan,
  useSpaceFilter,
  useSpacesEnabled,
} from '@kortix/ui/workspace';
import {
  CaretRightIcon,
  FolderPlusIcon,
  FunnelSimpleIcon,
  ListBulletsIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SquaresFourIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type UIEvent,
} from 'react';

import {
  AppArtifactCard,
  AppRow,
  ArtifactCard,
  ArtifactRow,
  CreatingCard,
  type FolderPreviewItem,
} from '@/features/artifacts/artifact-card';
import { folderChildren, folderPath } from '@/features/artifacts/artifact-folder-tree';
import {
  ReviewCrumb,
  ReviewFolders,
  ReviewOutputs,
  useReviewFolders,
} from '@/features/artifacts/review-library';
import { narrowReviewFolders } from '@/features/artifacts/review-folders';
import { artifactHref } from '@/features/artifacts/artifact-meta';
import { ImportDialog } from '@/features/artifacts/import/import-dialog';
import { useTranslations } from '@/i18n/use-translations';

import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { BackgroundApps, useBackgroundOpen } from './app-background-list';
import { LIBRARY_PAGE as PAGE, LibraryBodySkeleton } from './library-skeleton';
import { APP_GRID_COLUMN_OPTIONS, APP_GRID_CONTAINER, useAppGridColumns } from './app-density';
import {
  LIBRARY_TABS,
  TAB_ICON,
  artifactKind,
  itemKey,
  itemName,
  itemTab,
  itemTimes,
  type LibraryItem,
  type LibraryTab,
} from './apps-library';

const ArtifactFolderActions = dynamic(
  () => import('@/features/artifacts/artifact-folders').then((m) => m.ArtifactFolderActions),
  { ssr: false },
);
const ArtifactFolderCrumb = dynamic(
  () => import('@/features/artifacts/artifact-folders').then((m) => m.ArtifactFolderCrumb),
  { ssr: false },
);
const ArtifactFolderEditor = dynamic(
  () => import('@/features/artifacts/artifact-folders').then((m) => m.ArtifactFolderEditor),
  { ssr: false },
);
const ArtifactFolderRow = dynamic(
  () => import('@/features/artifacts/artifact-folders').then((m) => m.ArtifactFolderRow),
  { ssr: false },
);
const ArtifactFolderTile = dynamic(
  () => import('@/features/artifacts/artifact-folders').then((m) => m.ArtifactFolderTile),
  { ssr: false },
);

const EMPTY_FOLDERS: ArtifactFolder[] = [];
const EMPTY_ARTIFACTS: Artifact[] = [];
const EMPTY_APPS: App[] = [];
const EMPTY_PREVIEW_ITEMS: FolderPreviewItem[] = [];

type LibrarySort = 'activity' | 'name' | 'created';
const SORTS: LibrarySort[] = ['activity', 'name', 'created'];
/** The page's layout: preview cards, or one row per item. */
type LibraryLayout = 'grid' | 'list';
const LAYOUTS: LibraryLayout[] = ['grid', 'list'];
/** Where there are no artifacts (no Files storage), the library is the project's Apps. */
const APP_TABS: readonly LibraryTab[] = ['all', 'app'];
/** The artifact list route's maximum page. A full page means older artifacts exist: then the server filters. */
const ARTIFACT_PAGE = 200;
/**
 * What Create offers besides a doc, a sheet, slides and a folder: each starts a session on
 * `/apps/new`, set to that kind. Slides are a blank deck (its empty page offers Ask Kortix).
 */
const SESSION_KINDS = ['app'] as const;
/** The Artifacts page: every kind but Apps. */
const ARTIFACT_TABS: readonly LibraryTab[] = LIBRARY_TABS.filter((tab) => tab !== 'app');
/** Which page this is: `apps` (`/apps`, the project's Apps) or `artifacts` (`/artifacts`, with their folders). */
export type LibrarySection = 'apps' | 'artifacts';

/** The artifact list route's own filters (`listArtifacts` in the API), applied in the browser. */
function matchesArtifact(
  a: Artifact,
  scope: ArtifactListScope,
  q: string,
  viewerId: string | undefined,
): boolean {
  if (scope === 'mine' && a.created_by.user_id !== viewerId) return false;
  if (scope === 'shared' && a.created_by.user_id === viewerId) return false;
  if (scope === 'pinned' && !a.pinned) return false;
  return !q || a.title.toLowerCase().includes(q) || !!a.description?.toLowerCase().includes(q);
}

/** An App has no owner or pin: only All lists it, and a search matches its name or slug. */
function matchesApp(app: App, scope: ArtifactListScope, q: string): boolean {
  return (
    scope === 'all' &&
    (!q || app.name.toLowerCase().includes(q) || app.slug.toLowerCase().includes(q))
  );
}

function sortItems(items: LibraryItem[], sort: LibrarySort): LibraryItem[] {
  const sorted = [...items];
  if (sort === 'name')
    return sorted.sort((a, b) =>
      itemName(a).localeCompare(itemName(b), undefined, { sensitivity: 'base' }),
    );
  const at = (item: LibraryItem) =>
    sort === 'created' ? itemTimes(item).created : itemTimes(item).updated;
  return sorted.sort((a, b) => at(b).localeCompare(at(a)));
}

/** A 403 on one read leaf (`project.app.read`, `project.artifact.read`) leaves that kind out; anything else is a failure. */
const failed = (query: { isError: boolean; error: unknown }) =>
  query.isError && !(query.error instanceof ApiError && query.error.status === 403);

/**
 * The gallery of the Apps page and the Artifacts page. `section` picks the page: `apps`
 * (`/workspaces/<id>/apps`) lists the Apps, with no folders and no kind tabs; `artifacts`
 * (`/workspaces/<id>/artifacts`) lists the docs, decks, sheets, PDFs and pages agents publish, with
 * their folders and a tab per kind.
 *
 * Artifacts has a Review tab too: what agents made or handed in for review, a folder per session
 * (`review-library.tsx`).
 *
 * At the root, All shows the folders and what is filed in none of them. A kind tab, a search or a
 * scope searches every folder. Inside a folder, everything narrows that folder. Artifacts opens on
 * Yours, and a folder link on All.
 */
export function LibraryView({
  projectId,
  apps,
  onOpenApp,
  canWrite,
  canAdmin,
  canCreate,
  hidden = false,
  section = 'apps',
}: {
  projectId: string;
  /** The page: `/apps` (Apps) or `/artifacts`. */
  section?: LibrarySection;
  /** The project's App list and its mutations (`useWorkspaceApps`), owned by the page with the App detail. */
  apps: ReturnType<typeof useWorkspaceApps>;
  onOpenApp: (appId: string) => void;
  /** project.app.write: may file an App in a folder. */
  canWrite: boolean;
  /** project.app.admin: sees the admins-only Apps. */
  canAdmin: boolean;
  /** project.session.start: Create may start a session for slides, a sheet or an App. */
  canCreate: boolean;
  /** An App open in this tab covers the library: it stays mounted, so tab, scope and search survive. */
  hidden?: boolean;
}) {
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const tSort = useTranslations('listSort');
  const tCommon = useTranslations('common');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // One list of up to 200 artifacts, filtered here: a tab, a search or a folder changes what
  // shows, not what loads. It loads whatever the flag says, as the Apps page always did: where the
  // project has no artifacts (no Files storage, or no artifact read) the API answers 403, and the
  // library is the project's Apps: no folder, no kind tab but Apps.
  // Canvases exist only where the `canvas` flag is on: no tab, no Create entry otherwise.
  const canvasOn = useFeatureFlag(projectId, 'canvas').enabled === true;
  const mode: LibrarySection = section;
  const showsApps = mode === 'apps';
  const showsArtifacts = mode === 'artifacts';
  const pageTitle = mode === 'apps' ? tI18nComplete.raw('text89dd748442c1') : t('title');
  const flag = useFeatureFlag(projectId, 'artifacts');
  const artifacts = useArtifacts(showsArtifacts ? projectId : null, {
    scope: 'all',
    limit: ARTIFACT_PAGE,
  });
  // A 403 wins over the flag: no artifact read means no folders and no kind tabs.
  const artifactsDenied = artifacts.error instanceof ApiError && artifacts.error.status === 403;
  const artifactsOn =
    showsArtifacts && (flag.enabled === true || artifacts.isSuccess) && !artifactsDenied;
  const artifactWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE);
  const canWriteArtifacts = artifactWrite.allowed === true;

  // Review lists what agents made, one folder per session (`?scope=review`, and `&session=<id>`
  // for an open one). It reads the review list too, not only the artifact list: an output may be a
  // file, and the server leaves an artifact made for a review out of the other tabs.
  // Without review access there is no such tab, and a link to it opens the artifacts.
  const reviewRead = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_REVIEW_READ);
  const canReview = reviewRead.allowed === true;
  const inReview = showsArtifacts && (canReview || reviewRead.isLoading) && searchParams.get('scope') === REVIEW;
  const reviewFlag = useFeatureFlag(projectId, 'review_outcome');
  const review = useReviewFolders(projectId, {
    enabled: canReview && (inReview || (showsArtifacts && !reviewFlag.isLoading && reviewFlag.enabled !== true)),
    all: inReview,
    artifacts: artifactsDenied ? EMPTY_ARTIFACTS : (artifacts.data ?? EMPTY_ARTIFACTS),
  });
  const reviewLoading = reviewRead.isLoading || review.loading || artifacts.isLoading;
  const madeFailed = artifacts.isError && !artifacts.data && !artifactsDenied;
  const showsReview = inReview || (showsArtifacts && canReview && (reviewFlag.enabled === true || review.submitted));
  const reviewKey = inReview ? searchParams.get('session') : null;
  const reviewFolder = reviewKey ? review.folders.find((f) => f.key === reviewKey) : undefined;
  const openReview = (session: string | null) => {
    const params = new URLSearchParams({ scope: REVIEW });
    if (session) params.set('session', session);
    router.push(`${pathname}?${params}`, { scroll: false });
  };

  // The open folder is `?folder=<id>`: a reload, Back and a copied link keep it.
  const folderId = artifactsOn && !inReview ? searchParams.get('folder') : null;
  const setFolderId = (id: string | null) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('scope', scope);
    if (id) params.set('folder', id);
    else params.delete('folder');
    router.push(`${pathname}?${params}`, { scroll: false });
  };
  // The picked tab is `?scope=<tab>`, for the same reason. With none picked, the page opens on
  // Yours, and a folder link shows the whole folder.
  // Without artifacts there is no scope menu, so no scope may hide every App.
  const scope: ArtifactListScope = artifactsOn
    ? (SCOPES.find((value) => value === searchParams.get('scope')) ?? (folderId ? 'all' : 'mine'))
    : 'all';
  const shownTab: ArtifactListScope | typeof REVIEW = inReview ? REVIEW : scope;
  const setScope = (next: ArtifactListScope | typeof REVIEW) => {
    if (next === shownTab) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('scope', next);
    // An open folder belongs to its side: a review folder closes on leaving Review, and the reverse.
    params.delete(next === REVIEW ? 'folder' : 'session');
    // Next syncs `useSearchParams` from this without a request.
    window.history.replaceState(null, '', `?${params}`);
  };
  const folders = useArtifactFolders(artifactsOn ? projectId : null);
  const allFolders = folders.data ?? EMPTY_FOLDERS;
  const currentFolder = useMemo(
    () => (folderId ? allFolders.find((f) => f.folder_id === folderId) : undefined),
    [allFolders, folderId],
  );
  const ancestors = useMemo(
    () => (folderId ? folderPath(allFolders, folderId).slice(0, -1) : EMPTY_FOLDERS),
    [allFolders, folderId],
  );
  const childFolders = useMemo(
    () => folderChildren(allFolders, currentFolder ? currentFolder.folder_id : null),
    [allFolders, currentFolder],
  );
  const [creatingFolder, setCreatingFolder] = useState(false);
  // Import: open from Create, or with the file someone drops on the page.
  const [importing, setImporting] = useState<{ file: File | null } | null>(null);
  const [fileOver, setFileOver] = useState(false);

  const [pickedTab, setTab] = useState<LibraryTab>('all');
  const [q, setQ] = useState('');
  const deferredQ = useDeferredValue(q);
  const [debouncedQ, setDebouncedQ] = useState('');
  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) {
      setDebouncedQ('');
      return;
    }
    const timer = setTimeout(() => setDebouncedQ(trimmed), 250);
    return () => clearTimeout(timer);
  }, [q]);
  // The search: "/" jumps to it.
  const searchRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const [sort, setSort] = useStoredSort<LibrarySort>('kortix:apps-sort', SORTS, 'activity');
  const [layout, setLayout] = useStoredSort<LibraryLayout>('kortix:apps-view', LAYOUTS, 'grid');
  const [gridColumns] = useAppGridColumns();
  const sortLabel = useMemo<Record<LibrarySort, string>>(
    () => ({
      activity: tSort('lastActivity'),
      name: tSort('name'),
      created: tSort('created'),
    }),
    [tSort],
  );
  const tabs = useMemo(
    () =>
      (mode === 'artifacts' ? ARTIFACT_TABS : APP_TABS).filter((t) => t !== 'canvas' || canvasOn),
    [mode, canvasOn],
  );
  // A project without artifacts has no kind tab to stay on.
  const tab: LibraryTab = tabs.includes(pickedTab) ? pickedTab : 'all';
  const query = deferredQ.trim().toLowerCase();
  const serverQuery = debouncedQ.toLowerCase();
  const filtered = !!query || scope !== 'all';
  // At the root, a kind tab or a filter looks in every folder; All with no filter shows the folders.
  const flat = tab !== 'all' || filtered;

  // A full list may leave older artifacts out: there the server filters too.
  const viewerId = useUiViewerId();
  const listFull = (artifacts.data?.length ?? 0) >= ARTIFACT_PAGE;
  const server = useArtifacts(listFull ? projectId : null, {
    scope,
    q: serverQuery || undefined,
    folder_id: folderId ?? (flat ? undefined : 'root'),
    limit: ARTIFACT_PAGE,
  });
  // Keep the loaded cards while the first server page is in flight.
  const useServer = listFull && (server.data !== undefined || server.isError);
  const artifactQuery = useServer ? server : artifacts;
  // A 403 after a load (read revoked) drops the cards it had cached.
  const artifactSource = useMemo(
    () => (artifactsDenied ? EMPTY_ARTIFACTS : (artifactQuery.data ?? EMPTY_ARTIFACTS)),
    [artifactsDenied, artifactQuery.data],
  );
  const shownArtifacts = useMemo(() => {
    if (useServer) return artifactSource;
    const inView = (folder: string | null | undefined) =>
      folderId ? folder === folderId : flat || !folder;
    return artifactSource.filter(
      (a) => inView(a.folder_id) && matchesArtifact(a, scope, query, viewerId),
    );
  }, [useServer, artifactSource, folderId, flat, scope, query, viewerId]);

  // The App list holds only the Apps the viewer may open (the API filters it). A card is an App
  // the project lists; its tabs and the background Apps are not cards (`gridApps`).
  const cardApps = useMemo(
    () => (apps.data && showsApps ? gridApps(apps.data, canAdmin) : EMPTY_APPS),
    [apps.data, showsApps, canAdmin],
  );
  // Without artifacts there are no folders to be in: every App is at the root.
  const shownApps = useMemo(() => {
    const inView = (folder: string | null | undefined) =>
      folderId ? folder === folderId : flat || !folder;
    return cardApps.filter(
      (app) => (!artifactsOn || inView(app.folder_id)) && matchesApp(app, scope, query),
    );
  }, [cardApps, artifactsOn, folderId, flat, scope, query]);

  // An item sits in its bound space, else its agent's space, else Project-wide. Spaces are work
  // in progress: with them off the page shows no filter, chip or "Move to space".
  const config = useProjectConfig(projectId);
  const spacesOn = useSpacesEnabled(projectId);
  const { spaces, groups, spaceOf } = useMemo(
    () =>
      spaceScope<Artifact | App>([...artifactSource, ...cardApps], config, spacesOn, (item) =>
        'artifact_id' in item ? item : item.display,
      ),
    [artifactSource, cardApps, config, spacesOn],
  );
  const spaceLabels = useMemo(
    () => new Map(groups.map((group) => [group.name, group.label])),
    [groups],
  );
  const [space, setSpace] = useSpaceFilter(projectId);
  const chip = (item: Artifact | App) =>
    spacesOn && space === ALL_SPACES ? spaceLabels.get(spaceOf(item)) : undefined;

  const items = useMemo(() => {
    const inSpace = (item: Artifact | App) => space === ALL_SPACES || spaceOf(item) === space;
    return sortItems(
      [
        ...shownApps.filter(inSpace).map((app): LibraryItem => ({ type: 'app', app })),
        ...shownArtifacts.filter(inSpace).map((artifact): LibraryItem => ({
          type: 'artifact',
          artifact,
          kind: artifactKind(artifact),
        })),
      ].filter((item) => tab === 'all' || itemTab(item) === tab),
      sort,
    );
  }, [shownApps, shownArtifacts, space, spaceOf, tab, sort]);
  const reviewFolders = useMemo(
    () => (inReview ? narrowReviewFolders(review.folders, { query, tab, sort }) : []),
    [inReview, review.folders, query, tab, sort],
  );
  const reviewOutputs = reviewKey
    ? (reviewFolders.find((f) => f.key === reviewKey)?.outputs ?? [])
    : [];
  const showFolders = artifactsOn && !filtered && tab === 'all';
  const shownFolders = showFolders ? childFolders : EMPTY_FOLDERS;
  // The Apps that run in the background: at the root, under All and Apps.
  const background = useMemo(() => {
    if (!(
      apps.data &&
      showsApps &&
      !folderId &&
      scope === 'all' &&
      (tab === 'all' || tab === 'app')
    )) {
      return EMPTY_APPS;
    }
    return hiddenApps(apps.data, canAdmin).filter(
      (app) => matchesApp(app, scope, query) && (space === ALL_SPACES || spaceOf(app) === space),
    );
  }, [apps.data, showsApps, folderId, scope, tab, canAdmin, query, space, spaceOf]);
  const triggers = useProjectTriggers(showsApps ? projectId : null);
  // Open or closed is the reader's call. Until they choose, it opens only with nothing above it.
  const [backgroundOpen, setBackgroundOpen] = useBackgroundOpen(projectId, items.length === 0);

  const { create } = useArtifactMutations(projectId);
  const newDoc = async () => {
    // The new doc shows where you are: a kind tab that hides docs goes back to All.
    if (tab !== 'all' && tab !== 'doc') setTab('all');
    try {
      // An empty doc, opened at once: its page shows "Title" and "Start typing".
      const a = await create.mutateAsync({
        folder_id: folderId,
        files: { 'index.md': { content: '\n' } },
      });
      router.push(artifactHref(projectId, a.artifact_id));
    } catch {
      errorToast(t('docCreateFailed'));
    }
  };
  const newSheet = async () => {
    if (tab !== 'all' && tab !== 'sheet') setTab('all');
    try {
      // An empty workbook, opened at once: its page offers Ask Kortix and the imports.
      const { BLANK_WORKBOOK_FILE, blankWorkbookBase64 } =
        await import('@kortix/ui/blank-workbook');
      const a = await create.mutateAsync({
        folder_id: folderId,
        title: t('untitledSheet'),
        files: { [BLANK_WORKBOOK_FILE]: { content_base64: await blankWorkbookBase64() } },
      });
      router.push(artifactHref(projectId, a.artifact_id));
    } catch {
      errorToast(t('sheetCreateFailed'));
    }
  };
  const newCanvas = async () => {
    if (tab !== 'all' && tab !== 'canvas') setTab('all');
    try {
      // An empty canvas, opened at once: its tools and Ask Kortix lay it out.
      const title = t('untitledCanvas');
      const a = await create.mutateAsync({
        folder_id: folderId,
        title,
        files: {
          'canvas.json': {
            content: `${JSON.stringify({ v: 1, title, launch: { view: 'canvas' }, pages: [], boards: {}, order: [], notes: {} }, null, 2)}\n`,
          },
        },
      });
      router.push(artifactHref(projectId, a.artifact_id));
    } catch {
      errorToast(t('canvasCreateFailed'));
    }
  };
  /** A blank deck, opened at once in the deck editor. `replace`: the sidebar's `?create=deck` asked. */
  const newDeck = async (replace = false) => {
    if (tab !== 'all' && tab !== 'slides') setTab('all');
    try {
      const { BLANK_DECK } = await import('@/features/artifacts/deck/deck-template');
      const title = t('untitledDeck');
      const a = await create.mutateAsync({
        folder_id: folderId,
        title,
        kind: 'slides',
        entry: 'index.html',
        files: { 'index.html': { content: BLANK_DECK(title) } },
      });
      if (replace) router.replace(artifactHref(projectId, a.artifact_id));
      else router.push(artifactHref(projectId, a.artifact_id));
    } catch {
      errorToast(t('deckCreateFailed'));
    }
  };

  const appsByParent = useMemo(() => {
    const map = new Map<string, App[]>();
    for (const row of apps.data ?? EMPTY_APPS) {
      const parent = row.display?.parent;
      if (!parent) continue;
      let list = map.get(parent);
      if (!list) {
        list = [];
        map.set(parent, list);
      }
      list.push(row);
    }
    return map;
  }, [apps.data]);

  const folderReady = !folderId || !!currentFolder;
  const canFile = artifactsOn && canWriteArtifacts && folderReady;
  const newHref = `${uiRoutes().project(projectId)}/apps/new`;
  // Apps show only at the root under All and Apps, and in folders under All and Apps; a kind tab or
  // a scope other than All lists no App, so the App list neither holds nor fails that view.
  const appsInView = showsApps && scope === 'all' && (tab === 'all' || tab === 'app');
  const loading =
    (appsInView && apps.isLoading) ||
    (showsArtifacts && (flag.isLoading || artifacts.isLoading)) ||
    (!!folderId && folders.isLoading);
  const appsFailed = appsInView && failed(apps) && !apps.data;
  const artifactsFailed = failed(artifactQuery) && !artifactQuery.data;
  const anything =
    (showsApps && !!apps.data?.length) || !!artifacts.data?.length || allFolders.length > 0;
  const clearFilters = () => {
    setQ('');
    if (!inReview) setScope('all');
  };

  const reveal = useLoadReveal(inReview ? reviewLoading : loading);
  const folderMissing = !!folderId && (folders.isError || (folders.isSuccess && !currentFolder));
  const empty = !items.length && !shownFolders.length && !background.length && !create.isPending;
  // Yours is where the page opens, not a filter the reader set: empty, it reads as a first visit.
  const landing = scope === 'mine' && !query && !folderId;

  // The toolbar sticks under the scrolled-away title; its hairline shows only once it sticks.
  // Cache the title's height via ResizeObserver so scroll never triggers forced synchronous layout.
  const [stuck, setStuck] = useState(false);
  const stuckRef = useRef(false);
  const inFolder = !!folderId || !!reviewKey;
  const titleInBar = !inFolder && mode === 'apps';
  const titleRef = useRef<HTMLDivElement>(null);
  const titleHeightRef = useRef(0);
  useEffect(() => {
    const node = titleRef.current;
    if (!node) {
      titleHeightRef.current = 0;
      return;
    }
    titleHeightRef.current = node.offsetHeight;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const box = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize;
      titleHeightRef.current = box ? box.blockSize : node.offsetHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [titleInBar, folderId, reviewKey]);
  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const next = event.currentTarget.scrollTop > titleHeightRef.current;
    if (stuckRef.current !== next) {
      stuckRef.current = next;
      setStuck(next);
    }
  }, []);
  // Search folds into its icon; "/" opens it from anywhere on the page.
  const [searchOpen, setSearchOpen] = useState(false);
  const showSearch = searchOpen || !!q;
  useEffect(() => {
    if (hidden) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))
        return;
      event.preventDefault();
      setSearchOpen(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden]);

  // A blank doc or sheet opens in its editor: Create makes them only while the editors are on.
  const onDoc = canFile ? newDoc : undefined;
  const onSheet = canFile ? newSheet : undefined;
  const onCanvas = canFile && canvasOn ? newCanvas : undefined;
  const onDeck = canFile ? () => void newDeck() : undefined;
  // Import makes a doc, a sheet or a deck: it shows where those editors do.
  const onImport = canFile ? () => setImporting({ file: null }) : undefined;
  // The sidebar's Create → Slides lands here as `?create=deck`: make the deck once, in its place.
  // Where it cannot run (no write, no artifacts, the editors off), the parameter just goes away.
  const createParam = searchParams.get('create');
  const createdFromParam = useRef(false);
  const canDeck = canFile;
  const createDecided = !loading && !artifactWrite.isLoading;
  useEffect(() => {
    if (createParam !== 'deck' || createdFromParam.current) return;
    if (canDeck) {
      createdFromParam.current = true;
      void newDeck(true);
      return;
    }
    if (!createDecided) return;
    createdFromParam.current = true;
    const params = new URLSearchParams(searchParams.toString());
    params.delete('create');
    router.replace(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createParam, canDeck, createDecided]);
  // `?create=import` (the Agent page's "+" → Import): the import dialog opens once, where it may.
  useEffect(() => {
    if (createParam !== 'import' || createdFromParam.current || !createDecided) return;
    createdFromParam.current = true;
    if (onImport) onImport();
    const params = new URLSearchParams(searchParams.toString());
    params.delete('create');
    router.replace(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createParam, createDecided]);
  // Apps start in a session; artifacts never do (Slides are a blank deck above).
  const sessionKinds = showsApps ? SESSION_KINDS : [];
  const sessionHref =
    canCreate && (showsApps || artifactsOn) && sessionKinds.length > 0 ? newHref : undefined;
  const createProps = {
    pending: create.isPending,
    onDoc,
    onSheet,
    onCanvas,
    onDeck,
    onImport,
    onFolder: canFile
      ? () => {
          // Only All shows folders: the new one shows where it lands.
          setScope('all');
          setCreatingFolder(true);
        }
      : undefined,
    sessionHref,
    sessionKinds,
  };
  const typeTabs = mode === 'apps' ? [] : tabs;
  // What each visible folder card previews: its first level only, folders first, newest first.
  const folderContentsMap = useMemo(() => {
    const map = new Map<string, FolderPreviewItem[]>();
    if (!showFolders || shownFolders.length === 0) return map;
    const artifactsByFolder = new Map<string, Artifact[]>();
    if (!artifactsDenied && artifacts.data) {
      for (const a of artifacts.data) {
        if (!a.folder_id) continue;
        let bucket = artifactsByFolder.get(a.folder_id);
        if (!bucket) {
          bucket = [];
          artifactsByFolder.set(a.folder_id, bucket);
        }
        bucket.push(a);
      }
    }
    for (const folder of shownFolders) {
      const folderArtifacts = (artifactsByFolder.get(folder.folder_id) ?? [])
        .slice()
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      map.set(folder.folder_id, [
        ...folderChildren(allFolders, folder.folder_id).map((f) => ({
          key: f.folder_id,
          name: f.name,
          kind: 'folder' as const,
        })),
        ...folderArtifacts.map((a) => ({
          key: a.artifact_id,
          name: a.title,
          kind: artifactKind(a),
        })),
      ]);
    }
    return map;
  }, [showFolders, shownFolders, allFolders, artifactsDenied, artifacts.data]);

  return (
    <div
      role="region"
      aria-label={pageTitle}
      hidden={hidden}
      className="relative flex h-svh flex-col overflow-hidden"
      // A file dragged in from the desktop imports here; a card or folder drag is not a file.
      onDragOver={(e) => {
        if (!onImport || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setFileOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileOver(false);
      }}
      onDrop={(e) => {
        if (!onImport || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setFileOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) setImporting({ file });
      }}
    >
      {creatingFolder ? (
        <ArtifactFolderEditor
          projectId={projectId}
          parent={currentFolder ?? null}
          onClose={() => setCreatingFolder(false)}
        />
      ) : null}
      {onImport ? (
        <ImportDialog
          projectId={projectId}
          folderId={folderId}
          open={!!importing}
          initialFile={importing?.file ?? null}
          onOpenChange={(open) => !open && setImporting(null)}
        />
      ) : null}
      {fileOver ? (
        <div
          aria-hidden
          className="border-ring bg-background/80 pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-xl border-2 border-dashed"
        >
          <span className="text-sm font-medium">{t('import.dropTitle')}</span>
        </div>
      ) : null}
      {reviewKey ? (
        <ProjectPageHeader
          // A review folder's path: Artifacts › Review › the session.
          title={reviewFolder?.name ?? (reviewLoading ? '' : t('folderUnavailable'))}
          breadcrumb={
            <nav
              aria-label={t('folderNavigation')}
              className="me-0.5 flex min-w-0 shrink items-center gap-2"
            >
              <span className="hidden min-w-0 shrink items-center gap-2 sm:flex">
                <ReviewCrumb name={pageTitle} onOpen={() => router.push(pathname, { scroll: false })} />
                <CaretRightIcon className="text-muted-foreground size-3 shrink-0" aria-hidden />
              </span>
              <ReviewCrumb name={t('scope.review')} onOpen={() => openReview(null)} back />
              <CaretRightIcon
                className="text-muted-foreground hidden size-3 shrink-0 sm:block"
                aria-hidden
              />
            </nav>
          }
          titleAccessory={
            reviewLoading ? (
              <span role="status" aria-label={tCommon('loading')}>
                <Loading className="size-3.5" />
              </span>
            ) : undefined
          }
        />
      ) : folderId ? (
        <ProjectPageHeader
          // In a folder the header is its path: Artifacts › parents › the folder (the h1), then its menu.
          title={
            currentFolder?.name ??
            (folders.isError
              ? t('folderLoadFailed')
              : folders.isSuccess
                ? t('folderUnavailable')
                : '')
          }
          breadcrumb={
            <nav
              aria-label={t('folderNavigation')}
              className="me-0.5 flex min-w-0 shrink items-center gap-2"
            >
              {/* A phone shows only the parent crumb: the open folder's name keeps the room. */}
              <span
                className={cn(
                  'min-w-0 shrink items-center',
                  ancestors.length ? 'hidden sm:flex' : 'flex',
                )}
              >
                <ArtifactFolderCrumb
                  projectId={projectId}
                  folderId={null}
                  name={pageTitle}
                  onOpen={() => setFolderId(null)}
                  back={!ancestors.length}
                />
              </span>
              {ancestors.map((folder, index) => (
                <span
                  key={folder.folder_id}
                  className={cn(
                    'min-w-0 shrink items-center gap-2',
                    index === ancestors.length - 1 ? 'flex' : 'hidden sm:flex',
                  )}
                >
                  <CaretRightIcon
                    className="text-muted-foreground hidden size-3 shrink-0 sm:block"
                    aria-hidden
                  />
                  <ArtifactFolderCrumb
                    projectId={projectId}
                    folderId={folder.folder_id}
                    name={folder.name}
                    onOpen={() => setFolderId(folder.folder_id)}
                    back={index === ancestors.length - 1}
                  />
                </span>
              ))}
              <CaretRightIcon
                className="text-muted-foreground hidden size-3 shrink-0 sm:block"
                aria-hidden
              />
            </nav>
          }
          titleAccessory={
            !currentFolder && !folders.isSuccess && !folders.isError ? (
              <span role="status" aria-label={tCommon('loading')}>
                <Loading className="size-3.5" />
              </span>
            ) : currentFolder ? (
              <span className="ms-0.5 flex shrink-0">
                <ArtifactFolderActions
                  folder={currentFolder}
                  folders={allFolders}
                  projectId={projectId}
                />
              </span>
            ) : undefined
          }
        />
      ) : (
        // No header bar at the root: the page title is the heading, and the sidebar opener floats
        // in the page's top-left corner (shown only while the sidebar is hidden).
        <div className="absolute start-3.5 top-1.5 z-20">
          <SidebarToggle />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto" onScroll={handleScroll}>
        {/* Apps has no tabs: its title leads the toolbar row, so the page is one line and the
            title stays in view once the bar sticks. Keyed to the section, not to a loaded flag,
            so the title never jumps between the two places. */}
        {titleInBar ? (
          <div ref={titleRef} className="pt-12" />
        ) : !inFolder ? (
          <div ref={titleRef} className={cn(PAGE, 'pt-14 pb-1')}>
            <h1 className="text-foreground text-2xl font-medium tracking-tight">{pageTitle}</h1>
          </div>
        ) : (
          // A folder has its breadcrumb bar above: room under its rule before the toolbar.
          <div ref={titleRef} className="pt-4" />
        )}

        <div
          data-stuck={stuck || undefined}
          className="group/bar bg-background data-[stuck]:border-border sticky top-0 z-10 border-b border-transparent transition-colors duration-(--duration-fast)"
        >
          {/* One 44px row when it fits. A phone wraps the tools under the tabs, so no label is cut. */}
          {/* Narrow and stuck, the bar slides under the floating sidebar opener: it starts after it. */}
          <div
            className={cn(
              PAGE,
              'flex min-h-12 items-center gap-x-3 gap-y-1.5 py-2 max-sm:flex-wrap',
              !inFolder && 'max-md:group-data-[stuck]/bar:ps-12',
            )}
          >
            {titleInBar ? (
              <h1
                className={cn(
                  'text-foreground min-w-0 truncate text-2xl font-medium tracking-tight',
                  showSearch && 'max-sm:sr-only',
                )}
              >
                {pageTitle}
              </h1>
            ) : null}
            {artifactsOn || showsReview ? (
              <Tabs
                value={shownTab}
                onValueChange={(next) => setScope(next as ArtifactListScope | typeof REVIEW)}
                className={cn('min-w-0 shrink-[4]', showSearch && 'max-sm:hidden')}
              >
                {/* Narrower than the tabs (a phone in some languages): they scroll sideways instead of clipping. */}
                <div className="[scrollbar-width:none] overflow-x-auto">
                  <TabsList
                    type="secondary"
                    size="sm"
                    aria-label={tApps('showSection')}
                    className="w-max"
                  >
                    {[...(artifactsOn ? SCOPE_TABS : ALL_TAB), ...(showsReview ? REVIEW_TAB : [])].map((value) => (
                      <TabsTrigger key={value} value={value} data-testid={`library-scope-${value}`}>
                        {t(`scope.${value}`)}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
              </Tabs>
            ) : null}
            {/* An open search on a phone hides the tabs: the tools take the row, the field on the text edge. */}
            {/* From `sm` up the row never wraps: the tabs give way first (and scroll), then the field, down to its floor. */}
            <div
              className={cn(
                'ms-auto flex min-w-0 items-center gap-1',
                showSearch && 'max-sm:w-full',
              )}
            >
              {showSearch ? (
                <InputGroupSearch className="w-full min-w-28 sm:w-56">
                  <InputGroupSearchIcon>
                    <MagnifyingGlassIcon />
                  </InputGroupSearchIcon>
                  <InputGroupSearchInput
                    ref={searchRef}
                    autoFocus
                    placeholder={mode === 'apps' ? tApps('search') : t('search')}
                    aria-label={mode === 'apps' ? tApps('search') : t('search')}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onBlur={() => setSearchOpen(false)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return;
                      setQ('');
                      setSearchOpen(false);
                      // The field unmounts: focus returns to the button that opened it.
                      requestAnimationFrame(() => searchButtonRef.current?.focus());
                    }}
                    variant="popover"
                    // 29px (`xs`), the height of the `sm` buttons and tabs beside it; the text stays their 14px.
                    size="sm"
                    className="text-sm"
                  />
                  {q ? (
                    <InputGroupSearchClear aria-label={tCommon('clear')} onClick={() => setQ('')} />
                  ) : null}
                </InputGroupSearch>
              ) : (
                <Hint label={mode === 'apps' ? tApps('search') : t('search')} side="bottom">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={mode === 'apps' ? tApps('search') : t('search')}
                    onClick={() => setSearchOpen(true)}
                    data-testid="library-search"
                    ref={searchButtonRef}
                  >
                    <MagnifyingGlassIcon />
                  </Button>
                </Hint>
              )}
              {anything || review.any ? (
                <FilterMenu
                  sort={sort}
                  onSortChange={setSort}
                  sortLabel={sortLabel}
                  tab={tab}
                  tabs={typeTabs}
                  onTabChange={setTab}
                  pinned={artifactsOn && !inReview ? scope === 'pinned' : undefined}
                  onPinnedChange={(on) => setScope(on ? 'pinned' : 'all')}
                />
              ) : null}
              {anything || review.any ? <LayoutToggle value={layout} onChange={setLayout} /> : null}
              <CreateMenu {...createProps} />
            </div>
          </div>
        </div>

        {/* The grid measures this column (`@container/apps`), not the window. `min-h-full flex-col`
            lets an empty or error state centre in the space below. */}
        <div className={cn(PAGE, 'flex flex-col gap-10 pt-6 pb-20', APP_GRID_CONTAINER)}>
          {/* A review folder is a session's, not a channel's. */}
          {inReview ? null : (
            <SpaceFilterTabs spaces={spaces} groups={groups} value={space} onValueChange={setSpace} />
          )}

          {!inReview && !folderId && failed(folders) ? (
            <ErrorState
              size="sm"
              title={t('folderLoadFailed')}
              action={
                <Button variant="outline" onClick={() => folders.refetch()}>
                  {t('retry')}
                </Button>
              }
            />
          ) : null}
          {inReview ? (
            reviewLoading ? (
              <div aria-busy>
                <LibraryBodySkeleton layout={layout} grid={APP_GRID_COLUMN_OPTIONS[gridColumns].grid} />
              </div>
            ) : (
              <div className={cn('flex flex-col gap-10', reveal)}>
                {review.error || madeFailed ? (
                  <ErrorState
                    size="sm"
                    title={t('reviewLoadFailed')}
                    action={
                      <Button
                        variant="outline"
                        onClick={() => {
                          if (review.error) review.retry();
                          if (madeFailed) void artifacts.refetch();
                        }}
                      >
                        {t('retry')}
                      </Button>
                    }
                  />
                ) : null}
                {reviewKey && !reviewFolder ? (
                  review.error || madeFailed ? null : (
                    <ErrorState
                      title={t('folderUnavailable')}
                      action={
                        <Button variant="outline" onClick={() => openReview(null)}>
                          {t('scope.review')}
                        </Button>
                      }
                    />
                  )
                ) : (reviewKey ? reviewOutputs : reviewFolders).length ? (
                  reviewKey ? (
                    <ReviewOutputs
                      projectId={projectId}
                      outputs={reviewOutputs}
                      layout={layout}
                      grid={APP_GRID_COLUMN_OPTIONS[gridColumns].grid}
                    />
                  ) : (
                    <ReviewFolders
                      folders={reviewFolders}
                      layout={layout}
                      grid={APP_GRID_COLUMN_OPTIONS[gridColumns].grid}
                      onOpen={openReview}
                    />
                  )
                ) : review.any ? (
                  <EmptyState
                    size="sm"
                    icon={MagnifyingGlassIcon}
                    title={t('emptyFiltered')}
                    action={
                      <Button
                        variant="outline"
                        onClick={() => {
                          clearFilters();
                          setTab('all');
                        }}
                      >
                        {t('clearFilters')}
                      </Button>
                    }
                  />
                ) : review.error || madeFailed ? null : (
                  <EmptyState size="sm" title={t('reviewEmpty')} />
                )}
              </div>
            )
          ) : folderMissing ? (
            folders.isError ? (
              <ErrorState
                title={t('folderLoadFailed')}
                action={
                  <Button variant="outline" onClick={() => folders.refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : (
              <ErrorState
                title={t('folderUnavailable')}
                action={
                  <Button variant="outline" onClick={() => setFolderId(null)}>
                    {pageTitle}
                  </Button>
                }
              />
            )
          ) : loading ? (
            <div aria-busy>
              <LibraryBodySkeleton layout={layout} grid={APP_GRID_COLUMN_OPTIONS[gridColumns].grid} />
            </div>
          ) : (
            // One element from the first load on: a tab, a filter or a refetch keeps it, so the fade runs once.
            <div className={cn('flex flex-col gap-10', reveal)}>
              {appsFailed || artifactsFailed ? (
                <ErrorState
                  size="sm"
                  title={appsFailed && !artifactsFailed ? t('appsLoadFailed') : t('loadError')}
                  description={(appsFailed ? apps.error : artifactQuery.error)?.message}
                  action={
                    <Button
                      variant="outline"
                      onClick={() => {
                        if (appsFailed) void apps.refetch();
                        if (artifactsFailed) void artifactQuery.refetch();
                      }}
                    >
                      {t('retry')}
                    </Button>
                  }
                />
              ) : null}
              {empty && !appsFailed && !artifactsFailed ? (
                (filtered && !landing) || tab !== 'all' ? (
                  <EmptyState
                    size="sm"
                    icon={MagnifyingGlassIcon}
                    title={mode === 'apps' ? tApps('noMatch') : t('emptyFiltered')}
                    action={
                      <Button
                        variant="outline"
                        onClick={() => {
                          clearFilters();
                          setTab('all');
                        }}
                      >
                        {t('clearFilters')}
                      </Button>
                    }
                  />
                ) : space !== ALL_SPACES ? (
                  <EmptyState
                    size="sm"
                    title={t('spaceEmpty', {
                      space: spaceFilterLabel(space, spaces, t('projectWide')),
                    })}
                    action={
                      <Button variant="outline" onClick={() => setSpace(ALL_SPACES)}>
                        {t('showAll')}
                      </Button>
                    }
                  />
                ) : folderId ? (
                  <EmptyState size="sm" title={t('emptyFolder')} />
                ) : artifactsOn || mode === 'artifacts' ? (
                  <EmptyState
                    size="sm"
                    title={t('empty')}
                    description={t('emptyHint')}
                    action={
                      landing && anything ? (
                        <Button variant="outline" onClick={() => setScope('all')}>
                          {t('showAll')}
                        </Button>
                      ) : undefined
                    }
                  />
                ) : (
                  // Apps only: no doc to start, so the Apps copy.
                  <EmptyState
                    icon={TAB_ICON.app}
                    title={tApps('empty.app.title')}
                    description={tApps('empty.app.description')}
                  />
                )
              ) : null}
              {layout === 'list' && (items.length || shownFolders.length) ? (
                <ul className="-mx-2 flex flex-col" data-testid="apps-list">
                  {shownFolders.map((folder) => (
                    <ArtifactFolderRow
                      key={folder.folder_id}
                      folder={folder}
                      folders={allFolders}
                      projectId={projectId}
                      onOpen={() => setFolderId(folder.folder_id)}
                    />
                  ))}
                  {items.map((item) =>
                    item.type === 'app' ? (
                      <AppRow
                        key={itemKey(item)}
                        projectId={projectId}
                        app={item.app}
                        folders={allFolders}
                        onOpen={onOpenApp}
                      />
                    ) : (
                      <ArtifactRow
                        key={itemKey(item)}
                        projectId={projectId}
                        artifact={item.artifact}
                        kind={item.kind}
                        current={spaceOf(item.artifact)}
                        spaces={spaces}
                        folders={allFolders}
                      />
                    ),
                  )}
                </ul>
              ) : layout === 'grid' && (items.length || shownFolders.length || create.isPending) ? (
                // Folders lead, then the items, in one grid. `gap-y` is larger than `gap-x`: each
                // caption hangs below its well, so an equal gap would crowd the next row into it.
                <div
                  className={cn('grid gap-x-8 gap-y-10', APP_GRID_COLUMN_OPTIONS[gridColumns].grid)}
                  data-testid="apps-grid"
                >
                  {shownFolders.map((folder) => (
                    <ArtifactFolderTile
                      key={folder.folder_id}
                      folder={folder}
                      contents={folderContentsMap.get(folder.folder_id) ?? EMPTY_PREVIEW_ITEMS}
                      folders={allFolders}
                      projectId={projectId}
                      onOpen={() => setFolderId(folder.folder_id)}
                    />
                  ))}
                  {/* The new artifact while the server writes it: the click shows at once. */}
                  {create.isPending ? <CreatingCard title={create.variables?.title} /> : null}
                  {items.map((item) =>
                    item.type === 'app' ? (
                      <AppArtifactCard
                        key={itemKey(item)}
                        projectId={projectId}
                        app={item.app}
                        shown={
                          item.app.display?.preview !== 'none'
                            ? item.app
                            : cardPreviewApp(
                                appsByParent.get(item.app.slug) ?? EMPTY_APPS,
                                item.app,
                                canAdmin,
                              )
                        }
                        space={chip(item.app)}
                        folders={allFolders}
                        onOpen={onOpenApp}
                      />
                    ) : (
                      <ArtifactCard
                        key={itemKey(item)}
                        projectId={projectId}
                        artifact={item.artifact}
                        kind={item.kind}
                        space={chip(item.artifact)}
                        current={spaceOf(item.artifact)}
                        spaces={spaces}
                        folders={allFolders}
                      />
                    ),
                  )}
                </div>
              ) : null}
              {!items.length && background.length ? (
                <p className="text-muted-foreground text-sm text-pretty">
                  {tI18nComplete.raw('text0d209cd1f377')}
                </p>
              ) : null}
              {background.length ? (
                <section
                  id="background-apps"
                  aria-label={tI18nComplete.raw('textea2b8a878841')}
                  data-testid="apps-background"
                >
                  <BackgroundApps
                    apps={background}
                    triggers={triggers.data?.triggers ?? []}
                    open={backgroundOpen}
                    onOpenChange={setBackgroundOpen}
                    onOpen={onOpenApp}
                  />
                </section>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Whose items show: the toolbar's tabs. Pinned is a filter in the filter menu. */
const SCOPE_TABS: ArtifactListScope[] = ['all', 'mine', 'shared'];
const SCOPES: ArtifactListScope[] = [...SCOPE_TABS, 'pinned'];
/** The outputs handed in for review. Not a scope of the artifact list: its own source. */
const REVIEW = 'review';
const REVIEW_TAB = [REVIEW] as const;
/** Without artifacts there is nothing to split by owner. */
const ALL_TAB: ArtifactListScope[] = ['all'];

/**
 * Create: a blank doc, sheet or deck (Slides) where you are, an App (it starts a session on
 * `/apps/new`), an import (a Google link or a file), or a folder where you are. Only what the viewer may make is listed; with
 * nothing, there is no button.
 */
function CreateMenu({
  pending,
  onDoc,
  onSheet,
  onCanvas,
  onDeck,
  onImport,
  onFolder,
  sessionHref,
  sessionKinds,
}: {
  pending: boolean;
  onDoc?: () => void;
  onSheet?: () => void;
  onCanvas?: () => void;
  onDeck?: () => void;
  /** A Google link or a file, made into a doc, a sheet or a deck. */
  onImport?: () => void;
  onFolder?: () => void;
  sessionHref?: string;
  /** What a session may make here: Slides only where artifacts list. */
  sessionKinds: readonly (typeof SESSION_KINDS)[number][];
}) {
  const tApps = useTranslations('appsList');
  const tImport = useTranslations('artifacts.import');
  const router = useRouter();
  if (!onDoc && !onFolder && !sessionHref) return null;
  const DocGlyph = KIND_GLYPH.doc;
  const SheetGlyph = KIND_GLYPH.sheet;
  const CanvasGlyph = KIND_GLYPH.canvas;
  const DeckGlyph = KIND_GLYPH.slides;
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-busy={pending || undefined}
          data-testid="library-create"
          className={onImport ? undefined : 'ms-1'}
        >
          {pending ? <Loading /> : <PlusIcon />}
          {tApps('createMenu')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onDoc ? (
          <DropdownMenuItem onSelect={onDoc} disabled={pending}>
            <DocGlyph /> {tApps('kind.doc')}
          </DropdownMenuItem>
        ) : null}
        {onSheet ? (
          <DropdownMenuItem onSelect={onSheet} disabled={pending}>
            <SheetGlyph /> {tApps('kind.sheet')}
          </DropdownMenuItem>
        ) : null}
        {onCanvas ? (
          <DropdownMenuItem onSelect={onCanvas} disabled={pending}>
            <CanvasGlyph /> {tApps('kind.canvas')}
          </DropdownMenuItem>
        ) : null}
        {onDeck ? (
          <DropdownMenuItem onSelect={onDeck} disabled={pending}>
            <DeckGlyph /> {tApps('kind.slides')}
          </DropdownMenuItem>
        ) : null}
        {sessionHref
          ? sessionKinds.map((kind) => {
              const Glyph = KIND_GLYPH[kind];
              return (
                <DropdownMenuItem
                  key={kind}
                  onSelect={() => router.push(`${sessionHref}?kind=${kind}`)}
                >
                  <Glyph /> {tApps(`kind.${kind}`)}
                </DropdownMenuItem>
              );
            })
          : null}
        {onFolder ? (
          <>
            {onDoc || sessionHref ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem onSelect={onFolder}>
              <FolderPlusIcon /> {tApps('kind.folder')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (!onImport) return menu;
  // Import sits beside Create as its own icon button: a Google link or a file, not a new blank.
  return (
    <ButtonGroup className="ms-1">
      {menu}
      <Hint label={tImport('title')}>
        <Button
          size="icon"
          aria-label={tImport('title')}
          disabled={pending}
          onClick={onImport}
          data-testid="library-import"
          // A hairline inside the filled pair; a separator element would show the page through it.
          className="before:bg-primary-foreground/25 relative before:absolute before:inset-y-1.5 before:left-0 before:w-px"
        >
          <UploadSimpleIcon />
        </Button>
      </Hint>
    </ButtonGroup>
  );
}

/**
 * The toolbar's filter: the order, the kind, and Pinned, in one menu with a label per group.
 * Marked while a kind or Pinned narrows the page.
 */
function FilterMenu({
  sort,
  onSortChange,
  sortLabel,
  tab,
  tabs,
  onTabChange,
  pinned,
  onPinnedChange,
}: {
  sort: LibrarySort;
  onSortChange: (next: LibrarySort) => void;
  sortLabel: Record<LibrarySort, string>;
  tab: LibraryTab;
  /** The kinds this project offers; none on the Apps page. */
  tabs: readonly LibraryTab[];
  onTabChange: (next: LibraryTab) => void;
  /** Absent when artifacts are off: nothing can be pinned. */
  pinned?: boolean;
  onPinnedChange: (next: boolean) => void;
}) {
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const active = tab !== 'all' || !!pinned;
  return (
    <DropdownMenu>
      <Hint label={tApps('filterLabel')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={tApps('filterLabel')}
            data-active={active || undefined}
            data-testid="library-view-menu"
            className="data-[active]:bg-secondary"
          >
            <FunnelSimpleIcon weight={active ? 'fill' : 'regular'} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>{tApps('sortSection')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={sort}
          onValueChange={(next) => onSortChange(next as LibrarySort)}
        >
          {SORTS.map((option) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {sortLabel[option]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {tabs.length > 1 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{tApps('typeSection')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={tab}
              onValueChange={(next) => onTabChange(next as LibraryTab)}
            >
              {tabs.map((option) => {
                const Glyph = option === 'all' ? null : KIND_GLYPH[option];
                return (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    data-testid={`apps-tab-${option}`}
                  >
                    {Glyph ? <Glyph /> : <SquaresFourIcon className="text-muted-foreground" />}
                    {tApps(`tabs.${option}`)}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </>
        ) : null}
        {pinned !== undefined ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              reverse
              checked={pinned}
              onCheckedChange={(next) => onPinnedChange(next === true)}
            >
              {t('scope.pinned')}
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Grid or list: one button that shows, and switches to, the other layout. */
function LayoutToggle({
  value,
  onChange,
}: {
  value: LibraryLayout;
  onChange: (next: LibraryLayout) => void;
}) {
  const tApps = useTranslations('appsList');
  const next: LibraryLayout = value === 'grid' ? 'list' : 'grid';
  const label = next === 'grid' ? tApps('viewGrid') : tApps('viewList');
  const Glyph = next === 'grid' ? SquaresFourIcon : ListBulletsIcon;
  return (
    <Hint label={label} side="bottom">
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        onClick={() => onChange(next)}
        data-testid={`apps-view-${next}`}
      >
        <Glyph />
      </Button>
    </Hint>
  );
}
