'use client';

import type { Drive, DriveEntry } from '@kortix/sdk';
import { driveDisplayLabel, driveMountHint, getFileIcon, ListedItemDialog, useDriveFolder, useFolderAccess } from '@kortix/ui/files';
import type { FileNode } from '@kortix/ui/internal/files/types';
import { useFilesStore } from '@kortix/ui/internal/stores/files-store';
import { ErrorState } from '@kortix/ui/error-state';
import { Button } from '@kortix/ui/button';
import { Home } from '@kortix/ui/internal/icons/home';
import { Skeleton } from '@kortix/ui/skeleton';
import { cn } from '@kortix/ui';
import { CaretRightIcon, FolderSimpleIcon, HardDriveIcon, HardDrivesIcon, HashIcon, UserIcon, UsersIcon, GitBranchIcon, SunDimIcon } from '@phosphor-icons/react';
import { type ComponentType, type CSSProperties, type Dispatch, type ReactNode, type SetStateAction, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import { useTranslations } from '@/i18n/use-translations';

import { distinguishPeople, driveFolderTest, toDrivePath, useConfigTreeInFiles, useDriveListedAccessFor, useHeldDrives } from './drive-explorer-source';

import { useFilesMemory } from './drive-memory';

const USERS = '/Users';

type Glyph = ComponentType<{ className?: string }>;

/** `/a/b/c` → `['/a', '/a/b', '/a/b/c']`. */
function ancestors(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  return parts.map((_, i) => `/${parts.slice(0, i + 1).join('/')}`);
}

/** One navigation over the server-filtered Drive listings and the permitted Repo source. */
export function DriveFolderTree({
  drive,
  path,
  onOpen,
  repo,
}: {
  drive: Drive;
  repo?: { active: boolean; onOpen: () => void };
  path: string;
  onOpen: (path: string) => void;
}) {
  const t = useTranslations('drives');
  const tSidebar = useTranslations('sidebar');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(ancestors(path)));
  const [leaves, setLeaves] = useState<ReadonlySet<string>>(() => new Set());
  // Moving to a folder (from the grid, a link, the breadcrumb) opens its way here too.
  useEffect(() => {
    setExpanded((prev) => {
      const way = ancestors(path).slice(0, -1);
      if (way.every((p) => prev.has(p))) return prev;
      return new Set([...prev, ...way]);
    });
  }, [path]);
  const toggle = useCallback(
    (p: string) =>
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(p)) next.delete(p);
        else next.add(p);
        return next;
      }),
    [],
  );
  const markLeaf = useCallback(
    (p: string, leaf: boolean) =>
      setLeaves((prev) => {
        if (prev.has(p) === leaf) return prev;
        const next = new Set(prev);
        if (leaf) next.add(p);
        else next.delete(p);
        return next;
      }),
    [],
  );
  const personal = drive.personalFolder;
  const configTree = useConfigTreeInFiles(drive.projectId);
  const isDrive = useMemo(() => driveFolderTest(drive.sharedWithMe, configTree), [drive.sharedWithMe, configTree]);
  // One row is marked: the file the preview shows while its row is drawn, else
  // the place or folder being browsed. The row itself reports that it is drawn
  // (`FileRow`), so a collapsed, hidden, removed or moved way to it marks the
  // folder. The grid opens files by relative path.
  const openFile = useFilesStore((s) => (s.view === 'viewer' && s.selectedFilePath ? toDrivePath(s.selectedFilePath) : null));
  const [drawn, setDrawn] = useState<string | null>(null);
  const marked = repo?.active ? null : openFile && drawn === openFile ? openFile : path;
  // "Can list" (AD82): a file seen by name only asks for access, in the dialog the grid opens, never the preview.
  const listedAccess = useDriveListedAccessFor(drive.driveId, drive.projectId);
  const [listed, setListed] = useState<FileNode | null>(null);
  const onListed = useCallback((e: DriveEntry) => setListed({ name: e.name, path: e.path, absolute: e.path, type: 'file', ignored: false, listOnly: true }), []);
  const tree = { drive, isDrive, current: repo?.active ? null : path, openFile, onDrawn: setDrawn, marked, expanded, leaves, onToggle: toggle, onLeaf: markLeaf, onOpen, onListed };

  return (
    // Absolute, so the tree scrolls by itself and never sets the page's height:
    // in flow, a long tree grew the whole page past the window, and the window
    // clips it, so neither the tree nor the grid could scroll. The host draws
    // the column (`DriveTreeColumn` in files-view.tsx).
    <nav aria-label={t('folderTree')} className="absolute inset-0 flex flex-col gap-3 overflow-y-auto p-2">
      <MemoryPlace drive={drive} path={path} onOpen={onOpen} />
      {personal ? (
        <ul className={LIST}>
          <PlaceRow icon={Home} label={t('myDrive')} active={marked === personal} onClick={() => onOpen(personal)} />
        </ul>
      ) : null}
      <ul className={LIST}>
        <PlaceRow icon={HardDrivesIcon} label={t('allFiles')} active={marked === '/'} onClick={() => onOpen('/')} />
        <li>
          <ul className={cn(LIST, GUIDE)} style={guideAt(0)}>
            <TreeChildren {...tree} parent="/" depth={1} />
          </ul>
        </li>
        {repo ? <PlaceRow icon={GitBranchIcon} label={tSidebar('repo')} active={repo.active} onClick={repo.onOpen} /> : null}
      </ul>
      {listedAccess ? (
        <ListedItemDialog node={listed} workspaceId={listedAccess.workspaceId} request={listed ? listedAccess.requestFor(listed) : null} onClose={() => setListed(null)} />
      ) : null}
    </nav>
  );
}

/*
 * One grid for every row. A row is [indent][slot][icon][name]: the indent is
 * 4 units a level, the slot (`w-5`) holds a folder's caret, or a place's own
 * glyph. So My files, All files and Repo share one edge, everything under
 * All files starts one step in, and a hairline runs down from the slot's
 * centre of the row it belongs to.
 */
const LIST = 'flex flex-col gap-px';
const ROW = 'text-foreground duration-fast relative flex h-7 min-w-0 items-center gap-1.5 rounded-md pe-2 text-sm transition-colors pointer-coarse:h-10';
/** The row's own fill: selected, or the pointer over it. The weight never changes. */
const rowFill = (active: boolean) => (active ? 'bg-active' : 'hover:bg-hover');
/** The name's button covers the whole row (`after:`), so the row is one target and its focus ring is the row. */
const ROW_TARGET = 'flex h-full min-w-0 flex-1 items-center gap-1.5 text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset';
/** Marks a row's own target (a place, a folder, a file): a host closes over a pick, never over a caret or a retry. */
const PICK = { 'data-tree-pick': '' };
const SLOT = 'flex w-5 shrink-0 items-center justify-center self-stretch';
const GUIDE = 'relative before:absolute before:inset-y-0 before:start-(--guide) before:w-px before:bg-border';
const indent = (depth: number) => ({ paddingInlineStart: `calc(var(--spacing) * ${1 + 4 * depth})` });
/** The slot's centre of a row at `depth`: where its children's guide runs. */
const guideAt = (depth: number): CSSProperties & { '--guide': string } => ({ '--guide': `calc(var(--spacing) * ${3.5 + 4 * depth} - 0.5px)` });

/** One Files shortcut over the ordinary Drive folders. */
function MemoryPlace({ drive, path, onOpen }: { drive: Drive; path: string; onOpen: (path: string) => void }) {
  const t = useTranslations('drives');
  const { enabled, v2, wiki: wikiFolder, agents: agentsFolder } = useFilesMemory(drive.projectId);
  const personal = drive.personalFolder ? `${drive.personalFolder}/Memory` : null;
  const wiki = useFolderAccess(drive.driveId, wikiFolder, enabled);
  const agents = useFolderAccess(drive.driveId, agentsFolder, v2);
  const mine = useFolderAccess(drive.driveId, personal ?? '/', enabled && !!personal);
  const [open, setOpen] = useState(false);
  const choices = [
    ...(wiki.isSuccess ? [{ label: t('memory.wiki'), path: wikiFolder }] : []),
    ...(v2 && agents.isSuccess ? [{ label: t('memory.agents'), path: agentsFolder }] : []),
    ...(personal && mine.isSuccess ? [{ label: t('memory.onlyMe'), path: personal }] : []),
  ];
  if (!enabled || !choices.length) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" className={cn('justify-start gap-2 px-2', choices.some((item) => item.path === path) && 'bg-active')}>
          <SunDimIcon className="text-muted-foreground" />
          {t('memory.title')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-44 flex-col gap-0.5 p-1">
        {choices.map((item) => (
          <Button key={item.path} type="button" variant="ghost" className="justify-start" {...PICK} onClick={() => { setOpen(false); onOpen(item.path); }}>
            {item.label}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** A place people go first: one click, no caret; its glyph sits in the caret slot. */
function PlaceRow({ icon: Icon, label, active, onClick }: { icon: Glyph; label: string; active: boolean; onClick: () => void }) {
  return (
    <li className={cn(ROW, rowFill(active))} style={indent(0)}>
      <button type="button" onClick={onClick} aria-current={active ? 'location' : undefined} className={ROW_TARGET} {...PICK}>
        <span aria-hidden className={SLOT}>
          <Icon className={cn('size-4', active ? 'text-foreground' : 'text-muted-foreground')} />
        </span>
        <span className="truncate">{label}</span>
      </button>
    </li>
  );
}

interface TreeProps {
  drive: Drive;
  /** The folder is a drive of its own (see `driveFolderTest`). */
  isDrive: (path: string) => boolean;
  current: string | null;
  /** The file the preview shows; its row reports itself through `onDrawn`. */
  openFile: string | null;
  onDrawn: Dispatch<SetStateAction<string | null>>;
  /** The one marked row's path (see `DriveFolderTree`); null while Repo is open. */
  marked: string | null;
  expanded: ReadonlySet<string>;
  leaves: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onLeaf: (path: string, leaf: boolean) => void;
  onOpen: (path: string) => void;
  /** A file at "Can list" (AD82) was picked: ask for access to it. */
  onListed: (entry: DriveEntry) => void;
}

function TreeChildren({ parent, depth, ...tree }: TreeProps & { parent: string; depth: number }) {
  const t = useTranslations('drives');
  const { drive, onLeaf } = tree;
  const list = useDriveFolder(drive.driveId, parent);
  // People stay under Users; other holder folders give way to their named drives.
  const held = useHeldDrives(drive.driveId, parent === '/' ? list.data?.entries : undefined);
  const listed = parent === '/' ? held.entries : list.data?.entries;
  const openFileWithList = useFilesStore((s) => s.openFileWithList);
  const entries = (parent === USERS ? distinguishPeople(listed ?? []) : listed ?? [])
    .filter((e) => e.type !== 'symlink' && !e.name.startsWith('.'))
    // Drives, then folders, then files: as the grid and the list order them.
    .sort(
      (a, b) =>
        Number(b.type === 'dir') - Number(a.type === 'dir') ||
        Number(tree.isDrive(b.path)) - Number(tree.isDrive(a.path)) ||
        a.name.localeCompare(b.name),
    );
  const loaded = list.isSuccess && !list.isFetching && !!listed;
  const files = entries.filter((e) => e.type !== 'dir').map((e) => e.path);
  // Loading and failed refreshes never turn an unknown folder into a leaf.
  useEffect(() => {
    if (parent !== '/') onLeaf(parent, loaded && entries.length === 0);
  }, [loaded, entries.length, parent, onLeaf]);
  if (list.isLoading || (list.isSuccess && !listed && !held.error)) {
    return (
      <li className={ROW} style={indent(depth)}>
        <span aria-hidden className={SLOT} />
        <Skeleton className="h-3 w-3/4 rounded-md" />
      </li>
    );
  }
  if (list.isError || held.error) {
    return (
      <li>
        <ErrorState size="sm" title={t('loadError')} action={<Button variant="outline" onClick={() => { void list.refetch(); if (held.error) void held.retry(); }}>{t('retry')}</Button>} />
      </li>
    );
  }
  return (
    <>
      {entries.map((e) => {
        if (e.type !== 'dir') {
          const listOnly = e.access === 'list';
          return (
            <FileRow
              key={e.path}
              path={e.path}
              name={e.name}
              depth={depth}
              active={tree.marked === e.path}
              open={tree.openFile === e.path}
              onDrawn={tree.onDrawn}
              // Asking for access moves nothing, so the tree's sheet stays open under the dialog.
              pick={!listOnly}
              onClick={() => {
                if (listOnly) return tree.onListed(e);
                if (tree.current === null) tree.onOpen(parent);
                openFileWithList(e.path, files, files.indexOf(e.path));
              }}
            />
          );
        }
        const mine = e.path === drive.personalFolder;
        const channel = e.name.startsWith('#');
        const icon = folderGlyph(e.path, { mine, channel, drive: tree.isDrive(e.path) });
        return (
          <TreeRow key={e.path} {...tree} depth={depth} path={e.path} name={driveDisplayLabel(e.path, t) ?? (mine ? t('treeYou', { name: e.name }) : channel ? e.name.slice(1) : e.name)} icon={icon}>
            <TreeChildren {...tree} parent={e.path} depth={depth + 1} />
          </TreeRow>
        );
      })}
    </>
  );
}

/** A file's row; the one the preview shows tells the tree it is drawn, before paint. */
function FileRow({ path, name, depth, active, open, onDrawn, pick, onClick }: { path: string; name: string; depth: number; active: boolean; open: boolean; onDrawn: TreeProps['onDrawn']; pick: boolean; onClick: () => void }) {
  useLayoutEffect(() => {
    if (!open) return;
    onDrawn(path);
    return () => onDrawn((p) => (p === path ? null : p));
  }, [open, path, onDrawn]);
  const icon = getFileIcon(name, { className: cn('size-4 shrink-0', active ? 'text-foreground' : 'text-muted-foreground') });
  return (
    <li className={cn(ROW, rowFill(active))} style={indent(depth)}>
      <span aria-hidden className={SLOT} />
      <button type="button" title={name} aria-current={active ? 'true' : undefined} {...(pick ? PICK : {})} onClick={onClick} className={ROW_TARGET}>
        {icon}
        <span className="truncate">{name}</span>
      </button>
    </li>
  );
}

/** Your own folder, people, a channel, a person's drive, a drive, or a folder. */
function folderGlyph(path: string, is: { mine: boolean; channel: boolean; drive: boolean }): Glyph {
  if (path === USERS) return UsersIcon;
  if (is.mine) return Home;
  if (is.channel) return HashIcon;
  if (is.drive) return path.startsWith(`${USERS}/`) ? UserIcon : HardDriveIcon;
  return FolderSimpleIcon;
}

function TreeRow({
  path,
  depth,
  name,
  icon: Icon,
  drive,
  marked,
  expanded,
  leaves,
  onToggle,
  onOpen,
  children,
}: TreeProps & { path: string; depth: number; name: string; icon: Glyph; children: ReactNode }) {
  const t = useTranslations('drives');
  const hint = driveMountHint(path);
  const leaf = leaves.has(path);
  const open = expanded.has(path) && !leaf;
  // Your own folder is marked on My files, not a second time under Users.
  const active = marked === path && path !== drive.personalFolder;
  return (
    <li>
      <div className={cn(ROW, rowFill(active))} style={indent(depth)}>
        {leaf ? (
          <span aria-hidden className={SLOT} />
        ) : (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? t('treeCollapse', { name }) : t('treeExpand', { name })}
            onClick={() => onToggle(path)}
            // Above the name's row-wide target, so the caret stays its own control.
            className={cn(SLOT, 'text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 relative z-10 rounded-sm outline-none focus-visible:ring-2')}
          >
            <CaretRightIcon weight="bold" className={cn('duration-fast size-3 transition-transform', open && 'rotate-90')} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onOpen(path);
            if (!expanded.has(path)) onToggle(path);
          }}
          className={ROW_TARGET}
          // Where sessions see it: a path from a result finds its row here.
          title={hint ? `${name} (${hint})` : name}
          aria-current={active ? 'page' : undefined}
          {...PICK}
        >
          <Icon className={cn('size-4 shrink-0', active ? 'text-foreground' : 'text-muted-foreground')} />
          <span className="truncate">{name}</span>
        </button>
      </div>
      {/* Mounted while expanded, also for a folder still loading: its listing decides the caret. */}
      {expanded.has(path) ? (
        <ul className={cn(LIST, GUIDE, 'mt-px', leaf && 'hidden')} style={guideAt(depth)}>
          {children}
        </ul>
      ) : null}
    </li>
  );
}
