/**
 * FilesNavPage — the project's repo files (web parity: features/project-files).
 * Opens from the drawer's Files pill (the `files` route: the hamburger) and,
 * as a sub-page over the thread, from the session ··· sheet's Files row
 * (`page:files-nav`, KRTX-1636: Go back in the hamburger's place, which
 * returns to that thread).
 * A READ-ONLY git-repo browser: each folder is one `GET /files?depth=1` read
 * (KRTX-1723: the recursive list stopped at 1,000 files and hid every folder
 * after them). Browse by version (branch), open a file, see its history, and
 * download a file or a folder as a zip. No write, rename or delete: project
 * files come from git.
 *
 * Layout (Jay, 2026-09-22):
 * - `PageHeader` with the large title and one right button, View options
 *   (sliders; a glass circle on iOS 26+, the Schedules page's `+` slot). On
 *   iOS it is the system pull-down menu (`NativeMenuButton`; Jay,
 *   2026-11-11): a Sort submenu and a View submenu (the active choice
 *   checked), then Download. Elsewhere it opens the View options sheet with
 *   the same three groups: Sort (four rows), View (Grid · List) and Download
 *   (this folder, or every file).
 * - Search (the Schedules page's `SearchListHeader`), then the breadcrumb
 *   (chips, never clipped). On iOS the search sits at the bottom instead
 *   (`BottomSearchBar`): the search circle sits bottom left, the version
 *   switcher bottom right (Jay, 2026-11-11). Inside a folder the
 *   hamburger (or, as a sub-page, Go back) stays: a crumb, or Android back,
 *   goes up one folder, never to home. Go back on the sub-page leaves the
 *   page from any folder.
 * - List: sections titled "Folders" and "Files", rows of `SettingsRow` in
 *   `SettingsGroupItem`s. Grid: 2-up tiles. Both are one virtualised
 *   `FlatList` (`buildFilesListItems`, COR-155).
 * - Search covers the whole repository, not the open folder: the server
 *   matches filenames, and `searchFileTree` ranks them and adds the folders
 *   their paths name (COR-155). Each result shows its folder under its name.
 * - The pinned bar (`PinnedBar`, the project drawer's bottom bar) holds only
 *   the version switcher, bottom left, floating over a fade of the page. On
 *   iOS 26+ it is a Liquid Glass button (`GlassButtons`: the glass is inside
 *   the button, never a layer behind it); elsewhere the secondary fill.
 *   Refresh is a pull on the list; there is no button.
 * - No scale, no opacity, no spring on a press: rows use `SettingsRow`'s
 *   pressed fill; tiles use `active:bg-accent`.
 *
 * A file opens in `FileSheet`, a `KortixBottomSheetModal` at full height: the
 * file name as the title, `FilePreview` as the body (the recent-files sheet's
 * layout), and a pinned bar with Download · History. History pushes in
 * (`sheet-push`) and a checkpoint pushes its diff in after it.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BackHandler, Platform, Pressable, RefreshControl, ScrollView, View, type ListRenderItem } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useColorScheme } from 'nativewind';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { SandboxFile } from '@/api/types';
import { PatchDiffView } from '@/components/diff/PatchDiffView';
import { FilePreview } from '@/components/files/FilePreviewRenderers';
import { FilePreviewBottomInsetContext } from '@/components/files/file-preview-webview';
import { getFilePreviewType } from '@/lib/files/preview-type';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, LIQUID_GLASS_AVAILABLE } from '@/components/kortix/liquid-glass';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { TopFade, useScrollFade } from '@/components/kortix/scroll-fade';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { SettingsGroup, SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { CopyContentButton, KortixBottomSheetModal, SheetTitleRow, useContentSheetBottomInset } from '@/components/kortix/sheet';
import { NATIVE_MENU_AVAILABLE, NativeMenuButton } from '@/components/kortix/native-menu-button';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { FileGlyph } from '@/components/files/file-icons';
import { downloadToDevice } from '@/lib/files/save-to-device';
import { buildFilesListItems, type FilesListItem } from '@/lib/files/files-list-items';
import { directoryChildren, isCutDirectory, searchFileTree, searchResultLocation, type TreeSearchEntry } from '@/lib/files/tree-search';
import { folderTone } from '@/lib/files/folder-tone';
import { haptics } from '@/lib/haptics';
import { noResultsLabel } from '@/lib/ui/search-filter';
import {
  CaretRightIcon,
  ClockCounterClockwiseIcon,
  DownloadSimpleIcon,
  FolderIcon,
  GitBranchIcon,
  GitCommitIcon,
  ListIcon,
  SlidersHorizontalIcon,
  SquaresFourIcon,
} from '@/lib/icons';
import {
  useProjectBranches,
  useProjectCommitDiff,
  useProjectFileContent,
  useProjectFileHistory,
  useProjectDirectory,
  useProjectFileSearch,
} from '@/lib/projects/hooks';
import { orderVersions, versionLabel } from '@/lib/projects/version-label';
import { projectArchiveRequest, workspaceFileRawRequest } from '@/lib/projects/projects-client';
import type { ProjectBranch, ProjectCommit } from '@/lib/projects/projects-client';
import { relativeTime } from '@/lib/projects/triggers-format';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

interface FilesNavPageProps {
  page: { id: string; label: string };
  projectId: string;
  /** As a sub-page: Go back in place of the hamburger. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

const basename = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const ext = (name: string) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};

/** Pinned config dirs: always first (web parity). */
const ELEVATED = new Set(['.kortix']);

type SortBy = 'name' | 'type';
type SortOrder = 'asc' | 'desc';
type ViewMode = 'list' | 'grid';

/** The View options sheet's Sort rows, in the order the old sort button cycled them. */
const SORT_OPTIONS: ReadonlyArray<{ by: SortBy; order: SortOrder; label: string }> = [
  { by: 'name', order: 'asc', label: 'Name, A to Z' },
  { by: 'name', order: 'desc', label: 'Name, Z to A' },
  { by: 'type', order: 'asc', label: 'Type, A to Z' },
  { by: 'type', order: 'desc', label: 'Type, Z to A' },
];
const VIEW_OPTIONS: ReadonlyArray<{ mode: ViewMode; label: string; icon: typeof ListIcon }> = [
  { mode: 'grid', label: 'Grid', icon: SquaresFourIcon },
  { mode: 'list', label: 'List', icon: ListIcon },
];
/** Space between the View options sheet's groups (the settings screens' gap). */
const OPTIONS_GROUP_GAP = 18;

/** A row or tile of the list. `parent` is set on a search result: its folder. */
type FileRow = SandboxFile & { parent?: string };

/** Space between the Folders and Files sections. */
const SECTION_GAP = 18;
const EMPTY_ITEMS: FilesListItem<FileRow>[] = [];

/** The pinned bar's controls are 40pt `icon` buttons. */
const BAR_CONTROL_HEIGHT = 40;
const SHEET_SNAP_POINTS = ['100%'];

/** Stable while a query loads: a new `[]` each render re-runs every memo below. */
const NO_ENTRIES: TreeSearchEntry[] = [];
const NO_CHILDREN: { dirs: string[]; files: TreeSearchEntry[] } = { dirs: [], files: [] };
/** A keystroke waits this long before it becomes a server search. */
const SEARCH_DEBOUNCE_MS = 200;

/**
 * A folder is a filled folder glyph in the folder's own tone. A file is its
 * type's glyph (`FileGlyph`: one per web language, the Kortix symbol on the
 * Kortix files, git on git's dotfiles), filled, in the muted foreground.
 */
function EntryIcon({ file, size }: { file: SandboxFile; size: number }) {
  const tone = useTone();
  if (file.type === 'directory') {
    return <FolderIcon size={size} weight="fill" color={THEME.accent[tone][folderTone(file.name)]} />;
  }
  return <FileGlyph name={file.name} size={size} />;
}

function fileSizeLabel(size: number | undefined): string | undefined {
  if (size == null) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// ─── Version sheet ────────────────────────────────────────────────────────────

function VersionSheet({
  branches,
  defaultBranch,
  value,
  isLoading,
  onSelect,
}: {
  branches: ProjectBranch[];
  defaultBranch: string;
  value: string;
  isLoading: boolean;
  onSelect: (ref: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const sorted = useMemo(() => orderVersions(branches, defaultBranch), [branches, defaultBranch]);
  return (
    <SheetScrollView
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
      {isLoading && sorted.length === 0 ? (
        <View className="gap-3">
          <Skeleton className="h-12 w-full rounded-2xl" />
          <Skeleton className="h-12 w-full rounded-2xl" />
        </View>
      ) : sorted.length === 0 ? (
        <Text variant="muted" className="px-2 py-6">
          No versions yet
        </Text>
      ) : (
        <SettingsGroup>
          {sorted.map((b) => (
            <SettingsRow
              key={b.name}
              icon={GitBranchIcon}
              label={versionLabel(b.name, branches)}
              value={b.name === defaultBranch ? 'Default' : b.committed_at ? relativeTime(b.committed_at) : undefined}
              checked={b.name === value}
              right={null}
              onPress={() => {
                haptics.selection();
                onSelect(b.name);
              }}
            />
          ))}
        </SettingsGroup>
      )}
    </SheetScrollView>
  );
}

// ─── File sheet: preview · history · checkpoint diff ─────────────────────────

type FileSheetView = { kind: 'preview' } | { kind: 'history' } | { kind: 'commit'; commit: ProjectCommit };

export function FileSheetBody({
  projectId,
  ref_,
  file,
  onCopyTextChange,
}: {
  projectId: string;
  ref_: string;
  file: { name: string; path: string };
  /** The file's text once it has loaded, else ''. */
  onCopyTextChange: (text: string) => void;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const contentInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const toast = useToast();
  const [view, setView] = useState<FileSheetView>({ kind: 'preview' });
  const [returning, setReturning] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const content = useProjectFileContent(projectId, file.path, ref_);
  const copyText = !content.isError && typeof content.data?.content === 'string' ? content.data.content : '';
  useEffect(() => {
    onCopyTextChange(copyText);
  }, [copyText, onCopyTextChange]);
  const history = useProjectFileHistory(projectId, view.kind === 'preview' ? null : file.path, ref_);

  const goTo = useCallback((next: FileSheetView, back: boolean) => {
    haptics.tap();
    setReturning(back);
    setView(next);
  }, []);

  const download = async () => {
    if (downloading) return;
    haptics.tap();
    setDownloading(true);
    try {
      // The file's raw bytes, never the text read above: that read is UTF-8 text, which corrupts or drops a binary file.
      const result = await downloadToDevice(await workspaceFileRawRequest(projectId, file.path, ref_), basename(file.name));
      if (result.status === 'saved') {
        haptics.success();
        toast.success(`Saved to ${result.folder}`);
      }
    } catch (e: any) {
      haptics.warning();
      toast.error(e?.message || 'Unable to download the file. Try again.');
    } finally {
      setDownloading(false);
    }
  };

  if (view.kind === 'commit') {
    return (
      <Animated.View key={view.commit.hash} entering={PUSH_IN} style={{ flex: 1 }}>
        <SheetTitleRow title={view.commit.short_hash} leading={<SheetBackButton onPress={() => goTo({ kind: 'history' }, true)} />} />
        <SheetScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: contentInset, gap: 12 }}
          showsVerticalScrollIndicator={false}>
          <View className="gap-1 px-2">
            <Text numberOfLines={3}>{view.commit.subject || '(no message)'}</Text>
            <Text variant="muted" numberOfLines={1}>
              {view.commit.author_name || 'Unknown'} · {relativeTime(view.commit.committed_at || view.commit.authored_at)}
            </Text>
          </View>
          <CommitDiff projectId={projectId} sha={view.commit.hash} path={file.path} isDark={isDark} />
        </SheetScrollView>
      </Animated.View>
    );
  }

  if (view.kind === 'history') {
    const commits = history.data?.commits ?? [];
    return (
      <Animated.View key="history" entering={returning ? POP_IN : PUSH_IN} style={{ flex: 1 }}>
        <SheetTitleRow title="History" leading={<SheetBackButton onPress={() => goTo({ kind: 'preview' }, true)} />} />
        <SheetScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: contentInset }}
          showsVerticalScrollIndicator={false}>
          {history.isLoading ? (
            <View className="gap-3">
              <Skeleton className="h-12 w-full rounded-2xl" />
              <Skeleton className="h-12 w-full rounded-2xl" />
              <Skeleton className="h-12 w-full rounded-2xl" />
            </View>
          ) : history.isError ? (
            <Text variant="muted" className="px-2 py-6 text-center">
              Unable to load the history
            </Text>
          ) : commits.length === 0 ? (
            <Text variant="muted" className="px-2 py-6 text-center">
              No checkpoints for this file yet
            </Text>
          ) : (
            <SettingsGroup>
              {commits.map((c) => (
                <SettingsRow
                  key={c.hash}
                  icon={GitCommitIcon}
                  label={c.subject || '(no message)'}
                  value={relativeTime(c.committed_at || c.authored_at)}
                  onPress={() => goTo({ kind: 'commit', commit: c }, false)}
                />
              ))}
            </SettingsGroup>
          )}
        </SheetScrollView>
      </Animated.View>
    );
  }

  const previewType = getFilePreviewType(file.name);
  return (
    <Animated.View key="preview" entering={returning ? POP_IN : undefined} style={{ flex: 1 }}>
      {/* The document fills the sheet and scrolls under the pinned bar; the
          renderers end their content `contentInset` above the edge. */}
      <FilePreviewBottomInsetContext.Provider value={contentInset}>
        {content.isLoading ? (
          <View className="flex-1 items-center justify-center" style={{ paddingBottom: contentInset }}>
            <KortixLoader size="small" />
          </View>
        ) : content.isError ? (
          <View className="flex-1 items-center justify-center gap-3 px-8" style={{ paddingBottom: contentInset }}>
            <Text variant="muted" className="text-center">
              This file cannot be shown as text. Download it to view.
            </Text>
          </View>
        ) : (
          <FilePreview content={content.data?.content ?? ''} fileName={file.name} previewType={previewType} filePath={file.path} />
        )}
      </FilePreviewBottomInsetContext.Provider>

      {/* The project drawer's pinned bar: Download · History, over a fade. */}
      <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={pageBackground} className="gap-2 px-4">
        {/* Download saves the file on the device, as it is (no PDF on mobile). */}
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          onPress={() => void download()}
          disabled={downloading}>
          <Icon as={DownloadSimpleIcon} size={18} className="text-foreground" />
          <Text>{downloading ? 'Downloading…' : 'Download'}</Text>
        </Button>
        <Button variant="secondary" className="flex-1 rounded-full" onPress={() => goTo({ kind: 'history' }, false)}>
          <Icon as={ClockCounterClockwiseIcon} size={18} className="text-foreground" />
          <Text>History</Text>
        </Button>
      </PinnedBar>
    </Animated.View>
  );
}

function CommitDiff({ projectId, sha, path, isDark }: { projectId: string; sha: string; path: string; isDark: boolean }) {
  const diff = useProjectCommitDiff(projectId, sha, path);
  if (diff.isLoading) return <Skeleton className="h-24 w-full rounded-xl" />;
  if (diff.isError || !diff.data) {
    return (
      <Text variant="muted" className="px-2">
        Unable to load this checkpoint's changes
      </Text>
    );
  }
  return <PatchDiffView patch={diff.data.patch} isDark={isDark} />;
}

// ─── Grid tile ────────────────────────────────────────────────────────────────

function FileTile({
  file,
  label,
  detail,
  onPress,
}: {
  file: SandboxFile;
  label: string;
  /** The second line: a search result's folder; else a file's size. */
  detail?: string;
  onPress: (file: SandboxFile) => void;
}) {
  const second = detail ?? (file.type === 'file' ? fileSizeLabel(file.size) : undefined);
  return (
    <Pressable
      onPress={() => onPress(file)}
      accessibilityRole="button"
      accessibilityLabel={file.name}
      className="gap-3 overflow-hidden rounded-2xl bg-card p-4 active:bg-accent">
      {/* The glyph's visible left edge sits ~3pt inside its box: pull it back so it
          lines up with the name below. */}
      <View style={{ marginLeft: -3 }}>
        <EntryIcon file={file} size={36} />
      </View>
      <View className="gap-0.5">
        {/* `small` is `leading-none`: a 14pt line clips g/p/y once
            `numberOfLines` clips to the line box. `leading-5` = text-sm's 20pt. */}
        <Text variant="small" className="leading-5" numberOfLines={1}>
          {label}
        </Text>
        {second ? (
          <Text variant="muted" className="text-xs" numberOfLines={1}>
            {second}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function FilesNavPage({
  page,
  projectId,
  onBack,
  onOpenDrawer,
}: FilesNavPageProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const insets = useSafeAreaInsets();
  const sheetBottomInset = useContentSheetBottomInset();
  const toast = useToast();
  const scrollFade = useScrollFade();
  // iOS: the search sits in the bottom bar with the version switcher (`BottomSearchBar`, 44pt).
  const bottomSearch = usesBottomSearch();
  const pinnedBarInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const bottomSearchInset = useBottomSearchInset();
  const contentInset = bottomSearch ? bottomSearchInset : pinnedBarInset;

  const [ref_, setRef] = useState('');
  const [path, setPath] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<SortBy>('name');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');
  const [viewMode, setViewMode] = useState<ViewMode>('grid'); // the grid is the default (Jay, 2026-09-22)
  const [openFile, setOpenFile] = useState<{ name: string; path: string } | null>(null);
  const [copyText, setCopyText] = useState('');
  const [downloadingDir, setDownloadingDir] = useState(false);
  const versionSheetRef = React.useRef<BottomSheetModal>(null);
  const fileSheetRef = React.useRef<BottomSheetModal>(null);
  const optionsSheetRef = React.useRef<BottomSheetModal>(null);

  const branchesQuery = useProjectBranches(projectId);
  const defaultBranch = branchesQuery.data?.default_branch ?? '';
  useEffect(() => {
    if (!ref_ && defaultBranch) setRef(defaultBranch);
  }, [defaultBranch, ref_]);

  const dirQuery = useProjectDirectory(projectId, ref_, path);
  const children = useMemo(
    () => (dirQuery.data ? directoryChildren(dirQuery.data.pages) : NO_CHILDREN),
    [dirQuery.data],
  );
  // An API older than paging cut the folder and sent no cursor.
  const dirCut = isCutDirectory(dirQuery.data?.pages ?? []);
  // A partial folder keeps the server's name order and the sort button is
  // off: a sorted subset would put the next page's rows above the ones shown.
  const dirPartial = dirQuery.hasNextPage || dirCut;

  const rows = useMemo<SandboxFile[]>(() => {
    const { dirs, files } = children;
    const cmp = (a: string, b: string) => {
      if (sortBy === 'type') {
        const t = ext(a).localeCompare(ext(b));
        if (t !== 0) return sortOrder === 'asc' ? t : -t;
      }
      const n = a.toLowerCase().localeCompare(b.toLowerCase());
      return sortOrder === 'asc' ? n : -n;
    };
    const elevated = dirs.filter((d) => ELEVATED.has(d)).sort();
    const otherDirs = dirs.filter((d) => !ELEVATED.has(d));
    const fileNodes = [...files];
    if (!dirPartial) {
      otherDirs.sort(cmp);
      fileNodes.sort((a, b) => cmp(basename(a.path), basename(b.path)));
    }
    const mk = (name: string, full: string, type: 'directory' | 'file', size?: number | null): SandboxFile => ({
      name,
      path: full,
      type,
      size: size ?? undefined,
    });
    return [
      ...elevated.map((d) => mk(d, path ? `${path}/${d}` : d, 'directory')),
      ...otherDirs.map((d) => mk(d, path ? `${path}/${d}` : d, 'directory')),
      ...fileNodes.map((f) => mk(basename(f.path), f.path, 'file', f.size)),
    ];
  }, [children, path, sortBy, sortOrder, dirPartial]);

  // Search covers the whole repository, not only this folder (COR-155): the
  // server matches filenames. A result shows its folder.
  // A keystroke updates the field first and searches after a short pause.
  // Cleared text applies at once: a folder tap and Go up clear the search,
  // and must not show the old results for a render.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const query = search ? debouncedSearch : '';
  const searching = query.trim().length > 0;
  const searchQuery = useProjectFileSearch(projectId, ref_, query);
  const matches = searchQuery.data ?? NO_ENTRIES;
  const visible = useMemo<FileRow[]>(() => {
    if (!searching) return rows;
    return searchFileTree(matches, query).map((r) => ({
      name: r.name,
      path: r.path,
      type: r.type,
      size: r.size,
      parent: r.parent,
    }));
  }, [matches, rows, query, searching]);
  const folders = useMemo(() => visible.filter((r) => r.type === 'directory'), [visible]);
  const files = useMemo(() => visible.filter((r) => r.type === 'file'), [visible]);
  const listItems = useMemo(() => buildFilesListItems(folders, files, viewMode), [folders, files, viewMode]);
  const segments = path ? path.split('/').filter(Boolean) : [];

  // The list on screen: a folder level, or the search results.
  const listQuery = searching ? searchQuery : dirQuery;
  const listLoading = listQuery.isLoading || (!ref_ && branchesQuery.isLoading);
  // A folder over one page (500 entries) loads the rest on "Load more items".
  const moreEntries = !searching && dirQuery.hasNextPage;
  // A failed "Load more" keeps the rows on screen; the footer reports it.
  const nextPageFailed = !searching && dirQuery.isFetchNextPageError;

  // Back inside a folder goes up one folder, not to project home (Jay,
  // 2026-09-22). Registered after ProjectScreen's handler, so it runs first.
  const goUp = useCallback(() => {
    haptics.tap();
    setPath((current) => current.split('/').filter(Boolean).slice(0, -1).join('/'));
    setSearch('');
  }, []);
  useEffect(() => {
    if (Platform.OS !== 'android' || !path) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goUp();
      return true;
    });
    return () => subscription.remove();
  }, [path, goUp]);

  const onRowPress = useCallback((file: SandboxFile) => {
    haptics.tap();
    if (file.type === 'directory') {
      setPath(file.path);
      setSearch('');
      return;
    }
    setOpenFile({ name: file.name, path: file.path });
    fileSheetRef.current?.present();
  }, []);

  // One FlatList item: a section title, a list row, or a grid line of tiles
  // (`buildFilesListItems`). Virtualised, so a folder of thousands of files
  // mounts only what is on screen (COR-155).
  const renderItem = useCallback<ListRenderItem<FilesListItem<FileRow>>>(
    ({ item }) => {
      const gap = item.first ? { marginTop: SECTION_GAP } : undefined;
      if (item.kind === 'title') {
        return (
          <Text variant="muted" className="mb-2 px-4" style={gap}>
            {item.label}
          </Text>
        );
      }
      if (item.kind === 'row') {
        const file = item.entry;
        return (
          <View style={gap}>
            <SettingsGroupItem index={item.index} count={item.count}>
              <SettingsRow
                leading={<EntryIcon file={file} size={22} />}
                label={file.name}
                description={searching ? searchResultLocation(file) : undefined}
                value={file.type === 'file' ? fileSizeLabel(file.size) : undefined}
                onPress={() => onRowPress(file)}
              />
            </SettingsGroupItem>
          </View>
        );
      }
      return (
        <View className="flex-row" style={[{ marginHorizontal: -4 }, gap]}>
          {item.entries.map((file) => (
            <View key={file.path} style={{ width: '50%', paddingHorizontal: 4, marginBottom: 8 }}>
              <FileTile
                file={file}
                label={file.name}
                detail={searching ? searchResultLocation(file) : undefined}
                onPress={onRowPress}
              />
            </View>
          ))}
        </View>
      );
    },
    [onRowPress, searching],
  );

  const chooseSort = (by: SortBy, order: SortOrder) => {
    haptics.selection();
    setSortBy(by);
    setSortOrder(order);
  };
  // A partial folder keeps the server's order (see `dirPartial`).
  const sortDisabled = dirPartial && !searching;

  const downloadDir = async () => {
    if (downloadingDir || !ref_) return;
    haptics.tap();
    setDownloadingDir(true);
    try {
      const name = (path ? basename(path) : 'workspace') || 'workspace';
      const request = await projectArchiveRequest(projectId, ref_, path || undefined);
      const result = await downloadToDevice(request, `${name}.zip`);
      if (result.status === 'saved') {
        haptics.success();
        toast.success(`Saved to ${result.folder}`);
      }
    } catch (e: any) {
      haptics.warning();
      toast.error(e?.message || 'Unable to download the folder. Try again.');
    } finally {
      setDownloadingDir(false);
    }
  };

  const [pulling, setPulling] = useState(false);
  const refresh = () => {
    setPulling(true);
    void Promise.all([listQuery.refetch(), branchesQuery.refetch()]).finally(() => setPulling(false));
  };

  const emptyLabel = listLoading
    ? null
    : listQuery.isError && !nextPageFailed
      ? ((listQuery.error as Error)?.message ?? 'Unable to load the files')
      : visible.length === 0 && !moreEntries
        ? query
          ? noResultsLabel(query)
          : path
            ? 'This folder is empty'
            : 'No files in this version'
        : null;

  const currentVersion = ref_ ? versionLabel(ref_, branchesQuery.data?.branches) : null;
  const versionSwitcher = (
    <GlassButtons>
      <Button
        variant={LIQUID_GLASS_AVAILABLE ? 'ghost' : 'secondary'}
        // `lg` beside the bottom search's 44pt circle; 40pt alone.
        size={bottomSearch ? 'lg' : 'default'}
        className="shrink rounded-full"
        onPress={() => {
          haptics.tap();
          versionSheetRef.current?.present();
        }}
        accessibilityLabel={`Version, ${currentVersion ?? 'none'}`}>
        <Icon as={GitBranchIcon} size={16} className="text-foreground" />
        <Text numberOfLines={1}>{currentVersion ?? '…'}</Text>
      </Button>
    </GlassButtons>
  );

  return (
    <View className="flex-1 bg-background">
      {/* Inside a folder the title is the folder's name. */}
      <PageHeader
        title={path ? basename(path) : page.label}
        onBack={onBack}
        onOpenDrawer={onBack ? undefined : onOpenDrawer}
        rightActions={
          NATIVE_MENU_AVAILABLE ? (
            // iOS: the system pull-down menu (Jay, 2026-11-11), Sort and View as
            // submenus with the active choice checked, then Download.
            <NativeMenuButton
              systemImage="slider.horizontal.3"
              accessibilityLabel="View options"
              items={[
                {
                  type: 'submenu',
                  title: 'Sort',
                  systemImage: 'arrow.up.arrow.down',
                  disabled: sortDisabled,
                  items: SORT_OPTIONS.map((option) => ({
                    type: 'action' as const,
                    title: option.label,
                    checked: option.by === sortBy && option.order === sortOrder,
                    onPress: () => chooseSort(option.by, option.order),
                  })),
                },
                {
                  type: 'submenu',
                  title: 'View',
                  systemImage: viewMode === 'grid' ? 'square.grid.2x2' : 'list.bullet',
                  items: VIEW_OPTIONS.map((option) => ({
                    type: 'action' as const,
                    title: option.label,
                    systemImage: option.mode === 'grid' ? 'square.grid.2x2' : 'list.bullet',
                    checked: viewMode === option.mode,
                    onPress: () => {
                      haptics.selection();
                      setViewMode(option.mode);
                    },
                  })),
                },
                {
                  type: 'action',
                  title: downloadingDir ? 'Downloading…' : path ? 'Download this folder' : 'Download all files',
                  systemImage: 'arrow.down.circle',
                  disabled: downloadingDir || !ref_,
                  onPress: () => void downloadDir(),
                },
              ]}
            />
          ) : (
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              optionsSheetRef.current?.present();
            }}
            accessibilityLabel="View options"
            accessibilityHint="Sort, grid or list, and download"
            hitSlop={{ top: 10, bottom: 10 }}>
            <Icon as={SlidersHorizontalIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
          )
        }
      />

      <PageContent>
        {bottomSearch ? null : <SearchListHeader value={search} onChangeText={setSearch} placeholder="Search files" />}

        {/* Breadcrumb: chips on one 40pt line, never clipped. The current
            folder is the last chip; every earlier chip goes back to it. */}
        {segments.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={{ alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8, gap: 4, minHeight: 40 }}>
            <Pressable
              onPress={() => {
                haptics.tap();
                setPath('');
              }}
              className="flex-row items-center gap-1.5 rounded-full px-2 py-1.5 active:bg-accent">
              <Text variant="muted">Files</Text>
            </Pressable>
            {segments.map((seg, i) => {
              const segPath = segments.slice(0, i + 1).join('/');
              const last = i === segments.length - 1;
              return (
                <React.Fragment key={segPath}>
                  <Icon as={CaretRightIcon} size={14} className="text-muted-foreground/60" />
                  <Pressable
                    disabled={last}
                    onPress={() => {
                      haptics.tap();
                      setPath(segPath);
                    }}
                    className="rounded-full px-2 py-1.5 active:bg-accent">
                    <Text variant={last ? 'default' : 'muted'} numberOfLines={1}>
                      {seg}
                    </Text>
                  </Pressable>
                </React.Fragment>
              );
            })}
          </ScrollView>
        ) : null}

        <View className="flex-1">
          <Animated.FlatList
            style={{ flex: 1 }}
            data={listLoading || emptyLabel ? EMPTY_ITEMS : listItems}
            keyExtractor={(item) => item.key}
            renderItem={renderItem}
            initialNumToRender={16}
            windowSize={11}
            onScroll={scrollFade.onScroll}
            scrollEventThrottle={16}
            contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: contentInset }}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={bottomSearch ? 'on-drag' : undefined}
            refreshControl={
              <RefreshControl
                refreshing={pulling}
                onRefresh={refresh}
                tintColor={THEME[isDark ? 'dark' : 'light'].mutedForeground}
              />
            }
            ListHeaderComponent={
              listLoading ? (
                <View className="gap-3 pt-3">
                  <Skeleton className="h-12 w-full rounded-2xl" />
                  <Skeleton className="h-12 w-full rounded-2xl" />
                  <Skeleton className="h-12 w-full rounded-2xl" />
                </View>
              ) : emptyLabel ? (
                <View className="items-center gap-4 px-6 pt-16">
                  <Text variant="muted" className="text-center">
                    {emptyLabel}
                  </Text>
                  {listQuery.isError && !nextPageFailed ? (
                    <Button variant="secondary" size="lg" className="rounded-full" onPress={refresh}>
                      <Text>Try again</Text>
                    </Button>
                  ) : null}
                </View>
              ) : undefined
            }
            ListFooterComponent={
              moreEntries && !listLoading && !emptyLabel ? (
                <View className="items-center gap-2 pt-4">
                  {nextPageFailed && !dirQuery.isFetchingNextPage ? (
                    <Text variant="small" className="text-center leading-5" accessibilityRole="alert">
                      Could not load more items. Try again.
                    </Text>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-full"
                    disabled={dirQuery.isFetchingNextPage}
                    onPress={() => {
                      haptics.tap();
                      void dirQuery.fetchNextPage();
                    }}>
                    <Text>{dirQuery.isFetchingNextPage ? 'Loading…' : 'Load more items'}</Text>
                  </Button>
                  <Text variant="muted" className="text-center">
                    {`Showing ${visible.length} items. Sorting applies once every item is loaded.`}
                  </Text>
                </View>
              ) : !searching && dirCut && !listLoading && !emptyLabel ? (
                <View className="items-center pt-4">
                  <Text variant="muted" className="text-center">
                    {`Showing the first ${visible.length} items`}
                  </Text>
                </View>
              ) : undefined
            }
          />
          <TopFade style={scrollFade.topFadeStyle} />

          {/* The project drawer's pinned bar: the version switcher, bottom
              left, floating over a fade of the page. iOS 26+: Liquid Glass
              inside the button (`GlassButtons`), so a press lands on the
              glass; elsewhere the secondary fill. On iOS the bar is
              `BottomSearchBar`: the switcher is its `leading`, the search
              circle sits at the right. */}
          {bottomSearch ? (
            <BottomSearchBar
              value={search}
              onChangeText={setSearch}
              placeholder="Search files"
              trailing={versionSwitcher}
              background={pageBackground}
            />
          ) : (
            <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={pageBackground} className="px-4">
              {versionSwitcher}
            </PinnedBar>
          )}
        </View>
      </PageContent>

      {/* View options: Sort · View · Download (the header's sliders button).
          Sort and View apply at once and keep the sheet open; Download
          closes it first, so the result toast is not under the sheet. */}
      <KortixBottomSheetModal ref={optionsSheetRef} title="View options" enableDynamicSizing enablePanDownToClose>
        {/* A sheet scroll view, not a plain View: gorhom's dynamic sizing
            needs its measured content height, and in landscape or at large
            text the seven rows outgrow the capped sheet, so they must scroll. */}
        <SheetScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: Math.max(sheetBottomInset, 16) + 8, gap: OPTIONS_GROUP_GAP }}>
          <SettingsGroup title="Sort">
            {SORT_OPTIONS.map((option) => (
              <SettingsRow
                key={`${option.by}-${option.order}`}
                label={option.label}
                checked={option.by === sortBy && option.order === sortOrder}
                right={null}
                disabled={sortDisabled}
                onPress={() => chooseSort(option.by, option.order)}
              />
            ))}
          </SettingsGroup>
          {sortDisabled ? (
            <Text variant="muted" className="-mt-2 px-2">
              Sorting applies once every item is loaded.
            </Text>
          ) : null}
          <SettingsGroup title="View">
            {VIEW_OPTIONS.map((option) => (
              <SettingsRow
                key={option.mode}
                icon={option.icon}
                label={option.label}
                checked={viewMode === option.mode}
                right={null}
                onPress={() => {
                  haptics.selection();
                  setViewMode(option.mode);
                }}
              />
            ))}
          </SettingsGroup>
          <SettingsGroup>
            <SettingsRow
              icon={DownloadSimpleIcon}
              label={path ? 'Download this folder' : 'Download all files'}
              value={downloadingDir ? 'Downloading…' : undefined}
              disabled={downloadingDir || !ref_}
              right={null}
              onPress={() => {
                optionsSheetRef.current?.dismiss();
                void downloadDir();
              }}
            />
          </SettingsGroup>
        </SheetScrollView>
      </KortixBottomSheetModal>

      {/* Version picker */}
      <KortixBottomSheetModal ref={versionSheetRef} title="Version" enableDynamicSizing maxDynamicContentSize={Math.floor(insets.top + 600)} enablePanDownToClose>
        <VersionSheet
          branches={branchesQuery.data?.branches ?? []}
          defaultBranch={defaultBranch}
          value={ref_}
          isLoading={branchesQuery.isLoading || branchesQuery.isFetching}
          onSelect={(r) => {
            setRef(r);
            setPath('');
            versionSheetRef.current?.dismiss();
          }}
        />
      </KortixBottomSheetModal>

      {/* File: preview, history, checkpoint diff. The recent-files sheet's layout. */}
      <KortixBottomSheetModal
        ref={fileSheetRef}
        title={openFile?.name}
        titleTrailing={copyText ? <CopyContentButton text={copyText} /> : undefined}
        snapPoints={SHEET_SNAP_POINTS}
        enableDynamicSizing={false}
        topInset={insets.top}
        enablePanDownToClose
        enableContentPanningGesture={false}
        backgroundStyle={{ backgroundColor: pageBackground }}
        onDismiss={() => {
          setOpenFile(null);
          setCopyText('');
        }}>
        {openFile ? <FileSheetBody projectId={projectId} ref_={ref_} file={openFile} onCopyTextChange={setCopyText} /> : null}
      </KortixBottomSheetModal>
    </View>
  );
}
