'use client';

import { Button } from '../../../primitives/button';
import type { DroppedEntry } from '../drop-tree';
import { type DriveListingProps, itemHandlers, listingWriteHandlers } from './explorer-listing';
import { ListedMark } from './listed-item';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../../../primitives/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { Label } from '../../../primitives/label';
import type { GitStatusType } from '../../tree/components/file-tree-item';
import type { FileNode } from '../../../internal/files/types';
import { cn } from '../../../lib/utils';
import { ManifestIssueMark } from './manifest-issue-mark';
import Loading from '../../../primitives/loading';
import { Copy } from '../../../icons/copy';
import {
  ArrowUpRightIcon as ArrowUpRight,
  ClipboardIcon as ClipboardCopy,
  EyeIcon as Eye,
  ClockCounterClockwiseIcon as History,
  DotsThreeIcon as MoreVertical,
  HardDriveIcon,
  LockSimpleIcon,
  PencilSimpleIcon,
  ScissorsIcon as Scissors,
  ShareNetworkIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useTranslations } from '../../../i18n';
import { type ComponentType, memo, type ReactNode, useState } from 'react';
import { useDriveRowInteractions } from './use-drive-row-interactions';
import { DriveFolderThumbnail, DriveThumbnail } from './drive-folder-thumbnail';
import { useItemSelection } from './drive-selection';
import { SelectionCheck, SelectMenuItem } from './drive-selection-ui';
import { FileThumbnail } from './file-thumbnail';
import { Download } from '../../../internal/icons/download';
import { ownClicks } from './own-clicks';

interface DriveGridItemProps {
  node: FileNode;
  displayName?: string;
  // Take the node, so one stable handler serves every card and `memo` holds.
  onClick: (node: FileNode) => void;
  onDoubleClick?: (node: FileNode) => void;
  onDownload?: (node: FileNode) => void;
  onRename?: (node: FileNode, newName: string) => void;
  onDelete?: (node: FileNode) => void;
  onHistory?: (node: FileNode) => void;
  /** Share this item: a Share entry in its menu. */
  onShare?: (node: FileNode) => void;
  onCopy?: (node: FileNode) => void;
  onCut?: (node: FileNode) => void;
  onDropMove?: (sourcePath: string, targetDirPath: string) => void;
  /** External files dropped onto THIS folder card. Absent = read-only source. */
  onDropUpload?: (files: File[], targetDirPath: string, entries?: DroppedEntry[]) => void;
  isDownloadingItem?: boolean;
  gitStatus?: GitStatusType;
  isCut?: boolean;
  /** On the clipboard as a copy (a cut is `isCut`): both wear the focus ring. */
  isCopied?: boolean;
  /** Still on its way up: the card shows a spinner until the server has it. */
  uploading?: boolean;
  /** A drive, not a folder: a drive unit instead of pages, and a drive glyph by its name. */
  drive?: boolean;
  /** The item is at "Can list" (`node.listOnly`): its menu asks for access. */
  onRequestAccess?: (node: FileNode) => void;
}

type DriveMenuItemComponent = ComponentType<{
  onClick?: () => void;
  disabled?: boolean;
  children: ReactNode;
}>;

type DriveMenuSeparatorComponent = ComponentType;

interface FolderDriveMenuProps {
  Item: DriveMenuItemComponent;
  Separator: DriveMenuSeparatorComponent;
  node: FileNode;
  onClick: () => void;
  onDownload?: (node: FileNode) => void;
  onShare?: (node: FileNode) => void;
  onCopy?: (node: FileNode) => void;
  onCut?: (node: FileNode) => void;
  onRename?: (node: FileNode, newName: string) => void;
  onDelete?: (node: FileNode) => void;
  startRenaming: () => void;
  isDownloadingItem?: boolean;
  openFolderLabel: string;
  copyPathLabel: string;
  onRequestAccess?: (node: FileNode) => void;
}

/** Request access, on an item at "Can list" (AD82) only: the same on a folder and a file. */
function DriveMenuRequestItem({ Item, node, onRequestAccess }: { Item: DriveMenuItemComponent; node: FileNode; onRequestAccess?: (node: FileNode) => void }) {
  const tDrives = useTranslations('drives.listed');
  if (!node.listOnly || !onRequestAccess) return null;
  return (
    <Item onClick={() => onRequestAccess(node)}>
      <LockSimpleIcon />
      {tDrives('requestAccess')}
    </Item>
  );
}

/** Share, when the item takes it: the same on a folder and a file. */
function DriveMenuShareItem({ Item, node, onShare }: { Item: DriveMenuItemComponent; node: FileNode; onShare?: (node: FileNode) => void }) {
  const tDrives = useTranslations('drives');
  if (!onShare) return null;
  return (
    <Item onClick={() => onShare(node)}>
      <ShareNetworkIcon />
      {tDrives('shareFolder')}
    </Item>
  );
}

/** Copy, cut, copy path, rename and delete: the same on a folder and a file. */
function DriveMenuSharedItems({
  Item,
  Separator,
  node,
  onCopy,
  onCut,
  onRename,
  onDelete,
  startRenaming,
  copyPathLabel,
}: Pick<
  FolderDriveMenuProps,
  | 'Item'
  | 'Separator'
  | 'node'
  | 'onCopy'
  | 'onCut'
  | 'onRename'
  | 'onDelete'
  | 'startRenaming'
  | 'copyPathLabel'
>) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const hasEditActions = Boolean(onRename || onDelete);

  return (
    <>
      {onCopy && (
        <Item onClick={() => onCopy(node)}>
          <ClipboardCopy />
          {tI18nComplete.raw('texte21f935f11d7')}
        </Item>
      )}
      {onCut && (
        <Item onClick={() => onCut(node)}>
          <Scissors />
          {tI18nComplete.raw('text1f45f02561f4')}
        </Item>
      )}
      <Item onClick={() => navigator.clipboard.writeText(node.path)}>
        <Copy />
        {copyPathLabel}
      </Item>
      {hasEditActions && (
        <>
          <Separator />
          {onRename && (
            <Item onClick={() => setTimeout(startRenaming, 100)}>
              <PencilSimpleIcon />
              {tI18nComplete.raw('text3064d79a295c')}
            </Item>
          )}
          {onDelete && (
            <Item onClick={() => onDelete(node)}>
              <TrashIcon />
              {tI18nComplete.raw('textc3812fc4acb8')}
            </Item>
          )}
        </>
      )}
    </>
  );
}

export function FolderDriveMenuItems({
  Item,
  Separator,
  node,
  onClick,
  onDownload,
  onShare,
  onCopy,
  onCut,
  onRename,
  onDelete,
  startRenaming,
  isDownloadingItem,
  openFolderLabel,
  copyPathLabel,
  onRequestAccess,
}: FolderDriveMenuProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');

  return (
    <>
      <Item onClick={onClick}>
        <ArrowUpRight />
        {openFolderLabel}
      </Item>
      <DriveMenuRequestItem Item={Item} node={node} onRequestAccess={onRequestAccess} />
      {onDownload && (
        <Item onClick={() => onDownload(node)} disabled={isDownloadingItem}>
          <Download />
          {isDownloadingItem ? 'Zipping...' : tI18nComplete.raw('textdda839b13617')}
        </Item>
      )}
      <DriveMenuShareItem Item={Item} node={node} onShare={onShare} />
      <Separator />
      <DriveMenuSharedItems
        Item={Item}
        Separator={Separator}
        node={node}
        onCopy={onCopy}
        onCut={onCut}
        onRename={onRename}
        onDelete={onDelete}
        startRenaming={startRenaming}
        copyPathLabel={copyPathLabel}
      />
    </>
  );
}

interface FileDriveMenuProps {
  Item: DriveMenuItemComponent;
  Separator: DriveMenuSeparatorComponent;
  node: FileNode;
  onClick: () => void;
  onDownload?: (node: FileNode) => void;
  onHistory?: (node: FileNode) => void;
  onShare?: (node: FileNode) => void;
  onCopy?: (node: FileNode) => void;
  onCut?: (node: FileNode) => void;
  onRename?: (node: FileNode, newName: string) => void;
  onDelete?: (node: FileNode) => void;
  startRenaming: () => void;
  checkpointHistoryLabel: string;
  copyPathLabel: string;
  onRequestAccess?: (node: FileNode) => void;
}

export function FileDriveMenuItems({
  Item,
  Separator,
  node,
  onClick,
  onDownload,
  onHistory,
  onShare,
  onCopy,
  onCut,
  onRename,
  onDelete,
  startRenaming,
  checkpointHistoryLabel,
  copyPathLabel,
  onRequestAccess,
}: FileDriveMenuProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');

  return (
    <>
      {/* A file at "Can list" opens nothing: its first entry asks for access. */}
      {node.listOnly && onRequestAccess ? (
        <DriveMenuRequestItem Item={Item} node={node} onRequestAccess={onRequestAccess} />
      ) : (
        <Item onClick={onClick}>
          <Eye />
          {tI18nComplete.raw('text324b134f57c7')}
        </Item>
      )}
      {onDownload && (
        <Item onClick={() => onDownload(node)}>
          <Download />
          {tI18nComplete.raw('textd6eafe823591')}
        </Item>
      )}
      {onHistory && (
        <Item onClick={() => onHistory(node)}>
          <History />
          {checkpointHistoryLabel}
        </Item>
      )}
      <DriveMenuShareItem Item={Item} node={node} onShare={onShare} />
      <Separator />
      <DriveMenuSharedItems
        Item={Item}
        Separator={Separator}
        node={node}
        onCopy={onCopy}
        onCut={onCut}
        onRename={onRename}
        onDelete={onDelete}
        startRenaming={startRenaming}
        copyPathLabel={copyPathLabel}
      />
    </>
  );
}

function selectFolderRenameInput(el: HTMLInputElement) {
  el.focus();
  el.select();
}

function selectFileRenameInput(el: HTMLInputElement) {
  el.focus();
  const dotIdx = el.value.lastIndexOf('.');
  el.setSelectionRange(0, dotIdx > 0 ? dotIdx : el.value.length);
}

const FolderCard = memo(function FolderCard({
  node,
  displayName,
  onClick,
  onDownload,
  onShare,
  onRename,
  onDelete,
  onCopy,
  onCut,
  onDropMove,
  onDropUpload,
  isDownloadingItem,
  isCut,
  isCopied,
  drive = false,
  onRequestAccess,
}: DriveGridItemProps) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tDrives = useTranslations('drives');
  const [contextOpen, setContextOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const {
    isDragOver, isDragging, isRenaming, setIsRenaming, renameName, setRenameName,
    renameInputRef, handleDragStart, handleDragEnd, handleDragOver, handleDragEnter,
    handleDragLeave, handleDrop, startRenaming, confirmRename,
  } = useDriveRowInteractions({
    node, onRename, onDropMove, onDropUpload, selectRenameInput: selectFolderRenameInput,
  });

  const openFolderLabel = drive
    ? tDrives('open')
    : tHardcodedUi.raw('featuresProjectFilesComponentsDriveGridView.line209JsxTextOpenFolder');
  const copyPathLabel = tHardcodedUi.raw(
    'featuresProjectFilesComponentsDriveGridView.line231JsxTextCopyPath',
  );
  const open = () => onClick(node);
  const Thumbnail = drive ? DriveThumbnail : DriveFolderThumbnail;
  const { selection, selected, selectMode, onClick: onItemClick } = useItemSelection(node, open);
  const folderMenuProps = {
    node,
    onClick: open,
    onDownload,
    onShare,
    onCopy,
    onCut,
    onRename,
    onDelete,
    startRenaming,
    isDownloadingItem,
    openFolderLabel,
    copyPathLabel,
    onRequestAccess,
  };

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <ContextMenuTrigger asChild>
        <div
          draggable={!isRenaming && !node.listOnly}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragOver={handleDragOver}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={isRenaming ? undefined : onItemClick}
          data-drive-item={node.path}
          className={cn(
            'group relative flex cursor-pointer flex-col gap-2 select-none',
            isCut && 'opacity-60',
            isDragging && 'opacity-30',
          )}
        >
          <Thumbnail
            path={node.path}
            className={cn(
              // Transparent at rest, so the marked border takes no space when it appears.
              'h-[120px] border border-transparent',
              // Copied, cut or selected: the focus border plus its soft 15% ring.
              (isCut || isCopied || selected) && 'border-ring ring-ring/15 ring-2',
              isDragOver && 'ring-primary ring-2',
            )}
          />
          {selectMode ? <SelectionCheck selected={selected} className="absolute top-2 left-2" /> : null}

          {!isRenaming && (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  onClick={(e) => e.stopPropagation()}
                  aria-label={tHardcodedUi.raw('i18nComplete.textf8d46c2570e7')}
                  variant="secondary"
                  size="icon"
                  className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
                >
                  <MoreVertical weight="bold" className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              {menuOpen ? (
                <DropdownMenuContent align="end">
                  <FolderDriveMenuItems
                    Item={DropdownMenuItem}
                    Separator={DropdownMenuSeparator}
                    {...folderMenuProps}
                  />
                </DropdownMenuContent>
              ) : null}
            </DropdownMenu>
          )}

          <div className="flex min-w-0 items-center gap-1.5 px-0.5">
            {drive ? <HardDriveIcon aria-hidden className="text-muted-foreground size-4 shrink-0" /> : null}
            {isRenaming ? (
              <input
                ref={renameInputRef}
                type="text"
                aria-label={tHardcodedUi.raw('i18nComplete.text3064d79a295c')}
                value={renameName}
                onChange={(e) => setRenameName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') confirmRename();
                  if (e.key === 'Escape') setIsRenaming(false);
                }}
                onBlur={confirmRename}
                onClick={(e) => e.stopPropagation()}
                className="border-primary/50 w-full border-b bg-transparent py-0.5 text-sm outline-none"
              />
            ) : (
              <>
                <span className="text-foreground truncate text-sm font-medium">{displayName ?? node.name}</span>
                <ListedMark node={node} />
              </>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      {contextOpen ? (
        <ContextMenuContent className="w-48">
          {selection?.selectionMenu(node, ContextMenuItem, ContextMenuSeparator) ?? (
            <>
              <SelectMenuItem selection={selection} node={node} Item={ContextMenuItem} Separator={ContextMenuSeparator} />
              <FolderDriveMenuItems
                Item={ContextMenuItem}
                Separator={ContextMenuSeparator}
                {...folderMenuProps}
              />
            </>
          )}
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
});

const FileCard = memo(function FileCard({
  node,
  onClick,
  onDoubleClick,
  onDownload,
  onRename,
  onDelete,
  onHistory,
  onShare,
  onCopy,
  onCut,
  isCut,
  isCopied,
  uploading,
  onRequestAccess,
}: DriveGridItemProps) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tDrives = useTranslations('drives');
  const [contextOpen, setContextOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const {
    isDragging, isRenaming, setIsRenaming, renameName, setRenameName,
    renameInputRef, handleDragStart, handleDragEnd, startRenaming, confirmRename,
  } = useDriveRowInteractions({
    node, onRename, selectRenameInput: selectFileRenameInput,
  });

  const copyPathLabel = tHardcodedUi.raw(
    'featuresProjectFilesComponentsDriveGridView.line420JsxTextCopyPath',
  );
  const checkpointHistoryLabel = tHardcodedUi.raw(
    'featuresProjectFilesComponentsDriveGridView.line402JsxTextCheckpointHistory',
  );
  const open = () => onClick(node);
  const { selection, selected, selectMode, onClick: onItemClick } = useItemSelection(node, open);
  const fileMenuProps = {
    node,
    onClick: open,
    onDownload,
    onHistory,
    onShare,
    onCopy,
    onCut,
    onRename,
    onDelete,
    startRenaming,
    checkpointHistoryLabel,
    copyPathLabel,
    onRequestAccess,
  };

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <ContextMenuTrigger asChild>
        <div
          draggable={!isRenaming && !node.listOnly}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onClick={isRenaming ? undefined : onItemClick}
          data-drive-item={node.path}
          onDoubleClick={isRenaming || !onDoubleClick ? undefined : ownClicks(() => onDoubleClick(node))}
          className={cn(
            'group relative flex cursor-pointer flex-col gap-2 select-none',
            isCut && 'opacity-60',
            isDragging && 'opacity-30',
          )}
        >
          <FileThumbnail
            filePath={node.path}
            fileName={node.name}
            // No preview until the server has the file: a read before the
            // write lands is a 404 the card would keep (D-08).
            deferPreview={uploading}
            // A file at "Can list" shows no preview: its content is not the caller's to read.
            listed={node.listOnly}
            onOpen={open}
            className={cn(
              'border-border h-[120px] rounded-xl border',
              // Copied, cut or selected: the focus border plus its soft 15% ring.
              (isCut || isCopied || selected) && 'border-ring ring-ring/15 ring-2',
            )}
          />
          {selectMode && !uploading ? (
            <SelectionCheck selected={selected} className="absolute top-2 left-2 z-10" />
          ) : null}
          {uploading ? (
            <span
              role="status"
              aria-label={tDrives('uploadingFile', { name: node.name })}
              className="bg-popover border-border absolute top-2 left-2 z-10 flex size-8 items-center justify-center rounded-lg border shadow-xs"
            >
              <Loading variant="spokes" className="size-4" />
            </span>
          ) : null}

          {!isRenaming && (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  onClick={(e) => e.stopPropagation()}
                  aria-label={tHardcodedUi.raw('i18nComplete.textf8d46c2570e7')}
                  variant="secondary"
                  size="icon"
                  className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
                >
                  <MoreVertical weight="bold" className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              {menuOpen ? (
                <DropdownMenuContent align="end">
                  <FileDriveMenuItems
                    Item={DropdownMenuItem}
                    Separator={DropdownMenuSeparator}
                    {...fileMenuProps}
                  />
                </DropdownMenuContent>
              ) : null}
            </DropdownMenu>
          )}

          <div className="flex min-w-0 items-center gap-1 px-0.5">
            {isRenaming ? (
              <input
                ref={renameInputRef}
                type="text"
                aria-label={tHardcodedUi.raw('i18nComplete.text3064d79a295c')}
                value={renameName}
                onChange={(e) => setRenameName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') confirmRename();
                  if (e.key === 'Escape') setIsRenaming(false);
                }}
                onBlur={confirmRename}
                onClick={(e) => e.stopPropagation()}
                className="border-primary/50 w-full border-b bg-transparent py-0.5 text-sm outline-none"
              />
            ) : (
              <>
                <span className="text-foreground truncate text-sm font-medium">{node.name}</span>
                <ListedMark node={node} />
                <ManifestIssueMark path={node.path} name={node.name} />
              </>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      {contextOpen ? (
        <ContextMenuContent className="w-48">
          {selection?.selectionMenu(node, ContextMenuItem, ContextMenuSeparator) ?? (
            <>
              <SelectMenuItem selection={selection} node={node} Item={ContextMenuItem} Separator={ContextMenuSeparator} />
              <FileDriveMenuItems
                Item={ContextMenuItem}
                Separator={ContextMenuSeparator}
                {...fileMenuProps}
              />
            </>
          )}
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
});

// ─── Main Grid View ─────────────────────────────────────────────────────────

export function DriveGridView(props: DriveListingProps) {
  const {
    dirs,
    files,
    onNavigateToDir,
    onOpenFile,
    onPreviewFile,
    onDownload,
    onDownloadDir,
    onHistory,
    gitStatusMap,
    clipboardPath,
    clipboardOperation,
    isDirDownloading,
    isFixed,
    isDrive,
    uploadingPaths,
    onShare,
    canShare,
    onRequestAccess,
    pathLabel,
  } = props;
  const { onRename, onDelete, onCopy, onCut, onDropMove, onDropUpload } = listingWriteHandlers(props);
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const shareOf = (node: FileNode) => (canShare?.(node.path) ? onShare : undefined);
  return (
    <div className="space-y-7 p-5">
      {dirs.length > 0 && (
        <section className="space-y-2">
          <SectionHeader label={tI18nComplete.raw('textc4d6bb200f4c')} count={dirs.length} />
          <div
            className="grid gap-x-4 gap-y-5"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(168px, 1fr))" }}
          >
            {dirs.map((node) => (
              <FolderCard
                key={node.path}
                node={node}
                displayName={pathLabel?.(node.path)}
                drive={isDrive?.(node.path)}
                onClick={onNavigateToDir}
                {...itemHandlers(node, {
                  onDownload: onDownloadDir,
                  onShare: shareOf(node),
                  onRename: isFixed?.(node.path) ? undefined : onRename,
                  onDelete: isFixed?.(node.path) ? undefined : onDelete,
                  onCopy,
                  onCut: isFixed?.(node.path) ? undefined : onCut,
                  onDropMove,
                  onDropUpload,
                })}
                onRequestAccess={onRequestAccess}
                isDownloadingItem={isDirDownloading(node.path)}
                isCut={clipboardOperation === 'cut' && clipboardPath === node.path}
                isCopied={clipboardOperation === 'copy' && clipboardPath === node.path}
              />
            ))}
          </div>
        </section>
      )}

      {files.length > 0 && (
        <section className="space-y-2">
          <SectionHeader label={tI18nComplete.raw('textabc7e9892806')} count={files.length} />
          <div
            className="grid gap-x-4 gap-y-5"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(168px, 1fr))" }}
          >
            {files.map((node) => (
              <FileCard
                key={node.path}
                node={node}
                onClick={onPreviewFile}
                onDoubleClick={onOpenFile}
                {...itemHandlers(node, {
                  onDownload,
                  onRename,
                  onDelete,
                  onHistory,
                  onShare: shareOf(node),
                  onCopy,
                  onCut,
                })}
                onRequestAccess={onRequestAccess}
                gitStatus={gitStatusMap.get(node.path)}
                isCut={clipboardOperation === 'cut' && clipboardPath === node.path}
                isCopied={clipboardOperation === 'copy' && clipboardPath === node.path}
                uploading={uploadingPaths?.has(node.path)}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function SectionHeader({
  label,
  count,
  icon,
}: {
  label: string;
  count: number;
  icon?: React.ReactNode;
}) {
  return (
    <div className="flex w-fit items-center justify-between gap-2 px-1">
      <Label className="text-foreground flex items-center gap-2 text-sm font-medium">
        {icon}
        {label}
      </Label>
      <span className="text-muted-foreground text-xs tabular-nums">{count}</span>
    </div>
  );
}
