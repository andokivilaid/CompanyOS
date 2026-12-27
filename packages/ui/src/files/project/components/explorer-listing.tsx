'use client';

import { Skeleton } from '../../../primitives/skeleton';
import { DriveGridSkeleton } from '../../../internal/components/drive-grid-skeleton';
import type { DroppedEntry } from '../drop-tree';
import type { GitStatusType } from '../../tree/components/file-tree-item';
import { useFilesStore, type ViewMode } from '../../../internal/stores/files-store';
import type { FileNode } from '../../../internal/files/types';
import { useMemo } from 'react';

/**
 * The listing core both explorers share (`DriveExplorer` and the read-only
 * `FileExplorerPage`): the sorted, partitioned rows, their loading skeleton,
 * and the props contract of the two views that render them.
 */

/** Sort and separate dirs and files, by the store's sort field and order. */
export function useSortedListing(files: FileNode[] | undefined, partial: boolean) {
  const sortBy = useFilesStore((s) => s.sortBy);
  const sortOrder = useFilesStore((s) => s.sortOrder);
  return useMemo(() => {
    if (!files)
      return {
        dirs: [] as FileNode[],
        fileItems: [] as FileNode[],
      };

    const sortFn = (a: FileNode, b: FileNode) => {
      let cmp = 0;
      switch (sortBy) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'type': {
          const extA = a.name.includes('.') ? a.name.split('.').pop() || '' : '';
          const extB = b.name.includes('.') ? b.name.split('.').pop() || '' : '';
          cmp = extA.localeCompare(extB);
          if (cmp === 0) cmp = a.name.localeCompare(b.name);
          break;
        }
        case 'modified':
        case 'size':
          cmp = a.name.localeCompare(b.name);
          break;
      }
      return sortOrder === 'desc' ? -cmp : cmp;
    };

    // A partial folder keeps the server's name order: a sorted subset would
    // put a later page's rows above the ones shown (KRTX-1723).
    const sorted = (nodes: FileNode[]) => (partial ? nodes : nodes.sort(sortFn));
    const dirs = sorted(files.filter((f) => f.type === 'directory'));
    const fileItems = sorted(files.filter((f) => f.type === 'file'));
    return { dirs, fileItems };
  }, [files, sortBy, sortOrder, partial]);
}

/**
 * The placeholder rows of a listing that is still loading. `instant`: the page
 * already drew this frame while its code loaded, so fading in again would blink.
 */
export function ListingSkeleton({
  viewMode,
  sections,
  instant = false,
}: {
  viewMode: ViewMode;
  sections?: 1 | 2;
  instant?: boolean;
}) {
  return (
    <div className={instant ? undefined : 'animate-in fade-in-0 duration-(--duration-moderate) motion-reduce:animate-none'}>
      {viewMode === 'grid' ? (
        // The grid's own shape, as the Drive page's loading state draws it.
        <DriveGridSkeleton sections={sections} />
      ) : (
        <div className="space-y-1 p-4">
          {Array.from({ length: 10 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full rounded-md" />
          ))}
        </div>
      )}
    </div>
  );
}

/** The props `DriveGridView` and `DriveListView` share. */
export interface DriveListingProps {
  dirs: FileNode[];
  pathLabel?: (path: string) => string | undefined;
  files: FileNode[];
  onNavigateToDir: (node: FileNode) => void;
  onOpenFile: (node: FileNode) => void;
  onPreviewFile: (node: FileNode) => void;
  onDownload: (node: FileNode) => void;
  onDownloadDir: (node: FileNode) => void;
  onRename?: (node: FileNode, newName: string) => void;
  onDelete?: (node: FileNode) => void;
  onHistory: (node: FileNode) => void;
  onCopy?: (node: FileNode) => void;
  onCut?: (node: FileNode) => void;
  onDropMove?: (sourcePath: string, targetDirPath: string) => void;
  /** External files dropped onto a folder upload into THAT folder. */
  onDropUpload?: (files: File[], targetDirPath: string, entries?: DroppedEntry[]) => void;
  gitStatusMap: Map<string, GitStatusType>;
  clipboardPath?: string;
  clipboardOperation?: string;
  isDirDownloading: (path: string) => boolean;
  /** Hide mutation context-menu entries (delete/rename/cut/copy). */
  readOnly?: boolean;
  /** Folders that cannot be renamed, cut or deleted (see `ExplorerCapabilities.fixedAt`). */
  isFixed?: (path: string) => boolean;
  /** Folders that are drives (see `ExplorerCapabilities.driveAt`): listed first, apart, as drives. */
  isDrive?: (path: string) => boolean;
  /** Paths still uploading. */
  uploadingPaths?: ReadonlySet<string>;
  /** Share one item from its menu. Absent, or `canShare` false for the item: no Share. */
  onShare?: (node: FileNode) => void;
  /** The items `onShare` serves. */
  canShare?: (path: string) => boolean;
  /**
   * Ask for access to an item at "Can list" (`node.listOnly`, AD82): its menu
   * offers Request access, and nothing that reads or changes it.
   */
  onRequestAccess?: (node: FileNode) => void;
}

/**
 * The handlers one item takes: all of them, or none for an item at "Can
 * list" (AD82), whose content the caller cannot read or change.
 */
export function itemHandlers<T extends object>(node: FileNode, handlers: T): Partial<T> {
  return node.listOnly ? {} : handlers;
}

/** The write handlers a listing passes to its rows: none when it is `readOnly`. */
export function listingWriteHandlers(
  props: DriveListingProps,
): Pick<DriveListingProps, 'onRename' | 'onDelete' | 'onCopy' | 'onCut' | 'onDropMove' | 'onDropUpload'> {
  if (props.readOnly) return {};
  const { onRename, onDelete, onCopy, onCut, onDropMove, onDropUpload } = props;
  return { onRename, onDelete, onCopy, onCut, onDropMove, onDropUpload };
}
