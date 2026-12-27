'use client';

import { useFilesStore, useFilesStoreApi } from '../../../internal/stores/files-store';
import { cn } from '../../../lib/utils';
import { useTabStore } from '../../../internal/stores/tab-store';
import { CaretRightIcon as ChevronRight, FolderIcon as FolderRoot } from '@phosphor-icons/react';
import { useTranslations } from '../../../i18n';
import { useCallback, useMemo } from 'react';
import { getFileIcon } from './file-icon';

// ---------------------------------------------------------------------------
// Shared breadcrumb segment rendering — used by both modes
// ---------------------------------------------------------------------------

interface BreadcrumbSegmentsProps {
  /** All path segments (e.g. ['workspace', 'src', 'index.ts']) */
  segments: string[];
  /** Called when a directory segment is clicked */
  onSegmentClick: (index: number) => void;
  /** Called when the home/root button is clicked */
  onHomeClick: () => void;
  /** When true, the last segment is rendered as a non-clickable label (file mode) */
  fileMode?: boolean;
  /** File icon element to show before the filename in file mode */
  fileIcon?: React.ReactNode;
  /** Root path constraint — segments above this are hidden */
  rootPath?: string | null;
  /** Called on double-click (for edit mode) */
  onDoubleClick?: () => void;
  /** Extra content after the breadcrumb segments (e.g. edit button) */
  trailing?: React.ReactNode;
}

function BreadcrumbSegments({
  segments,
  onSegmentClick,
  onHomeClick,
  fileMode,
  fileIcon,
  rootPath,
  onDoubleClick,
  trailing,
}: BreadcrumbSegmentsProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // When rootPath is set, only show segments at or below it
  const rootSegmentCount = useMemo(
    () => (rootPath ? rootPath.split('/').filter(Boolean).length : 0),
    [rootPath],
  );
  const visibleSegments = useMemo(
    () => (rootPath ? segments.slice(rootSegmentCount) : segments),
    [rootPath, segments, rootSegmentCount],
  );

  return (
    <nav
      className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
      onDoubleClick={onDoubleClick}
      title={onDoubleClick ? tI18nComplete.raw('text5efd0bed7735') : undefined}
    >
      {/* Home / root */}
      <button
        onClick={onHomeClick}
        aria-label={tI18nComplete.raw('text3a78695388b3')}
        className={cn(
          'flex shrink-0 cursor-pointer items-center gap-1 rounded-xl px-2 py-1 transition-colors',
          'hover:bg-muted',
          visibleSegments.length === 0
            ? 'text-foreground bg-muted/50 font-medium'
            : 'text-muted-foreground',
        )}
      >
        <FolderRoot className="h-3.5 w-3.5" />
      </button>

      {visibleSegments.map((segment, visibleIndex) => {
        // Skip 'workspace' when not sandboxed (rootPath null)
        if (!rootPath && visibleIndex === 0 && segment === 'workspace') return null;

        const isLast = visibleIndex === visibleSegments.length - 1;
        // Recover the absolute index for the click handler
        const absoluteIndex = rootPath ? visibleIndex + rootSegmentCount : visibleIndex;
        const pathToHere = '/' + segments.slice(0, absoluteIndex + 1).join('/');

        return (
          <div key={pathToHere} className="flex min-w-0 shrink-0 items-center gap-0.5">
            <ChevronRight className="text-muted-foreground h-3 w-3 shrink-0" />
            {isLast && fileMode ? (
              /* File name — non-clickable active segment with optional icon */
              <span className="text-foreground bg-muted/30 inline-flex max-w-[200px] items-center gap-1.5 truncate rounded-xl px-1.5 py-1 text-xs font-medium">
                {fileIcon}
                {segment}
              </span>
            ) : (
              <button
                onClick={() => onSegmentClick(absoluteIndex)}
                className={cn(
                  'max-w-[180px] cursor-pointer truncate rounded-xl px-1.5 py-1 text-xs transition-colors',
                  'hover:bg-muted',
                  isLast && !fileMode
                    ? 'text-foreground bg-muted/30 font-medium'
                    : 'text-muted-foreground',
                )}
              >
                {segment}
              </button>
            )}
          </div>
        );
      })}

      {trailing}
    </nav>
  );
}

// ---------------------------------------------------------------------------
// FilePathBreadcrumbs — file mode (receives filePath prop)
// ---------------------------------------------------------------------------

interface FilePathBreadcrumbsProps {
  /** Absolute path to the file being viewed */
  filePath: string;
  /** Optional className for the container */
  className?: string;
}

/**
 * Compact breadcrumb for the file viewer header.
 * Shows the full path to a file. Directory segments are clickable
 * and navigate to the Files tab. The filename segment shows the file icon
 * and is styled as the active/current item.
 */
export function FilePathBreadcrumbs({ filePath, className }: FilePathBreadcrumbsProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const filesStore = useFilesStoreApi();
  const rootPath = useFilesStore((s) => s.rootPath);
  const homePath = rootPath || '/workspace';

  const segments = useMemo(() => filePath.split('/').filter(Boolean), [filePath]);

  const fileName = segments[segments.length - 1] || '';

  const handleSegmentClick = useCallback(
    (index: number) => {
      const dirPath = '/' + segments.slice(0, index + 1).join('/');
      filesStore.getState().navigateToPath(dirPath);
      // The Files tab only: `/files` is no route of any host, so no URL is written.
      useTabStore.getState().openTab({
        id: 'page:/files',
        title: tI18nComplete.raw('textabc7e9892806'),
        type: 'page',
        href: '/files',
      });
    },
    [filesStore, segments, tI18nComplete],
  );

  const handleHomeClick = useCallback(() => {
    filesStore.getState().navigateToPath(homePath);
    useTabStore.getState().openTab({
      id: 'page:/files',
      title: tI18nComplete.raw('textabc7e9892806'),
      type: 'page',
      href: '/files',
    });
  }, [filesStore, homePath, tI18nComplete]);

  return (
    <div className={cn('min-w-0 flex-1', className)}>
      <BreadcrumbSegments
        segments={segments}
        onSegmentClick={handleSegmentClick}
        onHomeClick={handleHomeClick}
        fileMode
        fileIcon={getFileIcon(fileName, { className: 'h-3.5 w-3.5 shrink-0' })}
        rootPath={rootPath}
      />
    </div>
  );
}
