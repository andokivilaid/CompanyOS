'use client';

import {
  AppWindowIcon,
  ArrowSquareOutIcon,
  EyeIcon,
  FolderOpenIcon,
  HardDrivesIcon,
  LinkSimpleIcon,
  MagnifyingGlassIcon,
  ShareNetworkIcon,
} from '@phosphor-icons/react';
import { useContext, useState, type ComponentType, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { useUiRouter } from '../../providers/ui-provider';
import { Copy } from '../../icons/copy';
import { CopyMenuItem } from '../../internal/components/copy-menu-item';
import { DownloadIcon } from '../../icons/download';
import { isDesktop } from '../../internal/lib/desktop-detect';
import { copyDesktopFilePath, desktopCopiesFiles, desktopHasFiles, openDesktopWindow, revealDesktopFile } from '../../internal/lib/desktop';
import { isApplePlatform } from '../../lib/keys';
import { track } from '../../lib/telemetry';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '../../primitives/context-menu';
import { errorToast } from '../../primitives/toast';
import { contextBoxFor, ViewerOriginContext } from '../../session/composer/image-context';
import { revealKey, useFileAction } from './file-action';
import { copyFile, copyTargetImage, downloadOf, downloadTarget, fileKey, imageType, openInDefaultApp, quickLook, shareFile, showInFolder, type FileTarget } from './file-operations';
import { absoluteFilePath, relativeFilePath } from './file-paths';

type MenuItem = ComponentType<{ onClick?: () => void; onSelect?: (event: Event) => void; children?: ReactNode }>;

/**
 * Everything one file offers, for a right-click or a ⋯ menu: open, take its
 * link or path, and take the file out of Kortix. The rows for the system's own
 * apps exist in the desktop app only.
 */
export function FileMenuRows({
  target,
  onOpen,
  Item = ContextMenuItem,
  Separator = ContextMenuSeparator,
}: {
  target: FileTarget;
  onOpen?: () => void;
  Item?: MenuItem;
  Separator?: ComponentType;
}) {
  const t = useTranslations('fileActions');
  const tImage = useTranslations('imageMenu');
  const run = useFileAction();
  const shell = desktopHasFiles();
  const mac = isApplePlatform();
  const local = downloadOf(target);
  const relative = relativeFilePath(target.path);
  const { link, driveLink } = target;
  const router = useUiRouter();
  const onError = (error: unknown) => run(() => Promise.reject(error));
  /** A row that copies says "Copied" in its place. */
  const copyRow = (label: string, copy: () => Promise<unknown>, icon = <Copy />) => (
    <CopyMenuItem Item={Item} icon={icon} copy={copy} onError={onError}>
      {label}
    </CopyMenuItem>
  );
  const write = (text: string) => navigator.clipboard.writeText(text);
  return (
    <>
      {onOpen ? (
        <Item onClick={onOpen}>
          <EyeIcon />
          {t('open')}
        </Item>
      ) : null}
      {shell && link ? (
        <Item onClick={() => run(() => openDesktopWindow(link))}>
          <AppWindowIcon />
          {t('openInNewWindow')}
        </Item>
      ) : null}
      {shell && target.source.read ? (
        <Item onClick={() => run(() => openInDefaultApp(target))}>
          <ArrowSquareOutIcon />
          {t('openInDefaultApp')}
        </Item>
      ) : null}
      {shell && mac && target.source.read ? (
        <Item onClick={() => run(() => quickLook(target))}>
          <MagnifyingGlassIcon />
          {t('quickLook')}
        </Item>
      ) : null}
      {driveLink ? (
        <Item onClick={() => router.push(driveLink)}>
          <HardDrivesIcon />
          {t('openInDrive')}
        </Item>
      ) : null}
      {onOpen || shell || driveLink ? <Separator /> : null}
      {link ? copyRow(t('copyLink'), () => write(new URL(link, window.location.origin).href), <LinkSimpleIcon />) : null}
      {/* A file saved to this computer: its real place here. Any other: its place on the agent's computer. */}
      {copyRow(t('copyAbsolutePath'), () => (local ? copyDesktopFilePath(local.id) : write(absoluteFilePath(target.path))))}
      {relative ? copyRow(t('copyRelativePath'), () => write(relative)) : null}
      {target.source.read && imageType(target.name) ? copyRow(tImage('copyImage'), () => copyTargetImage(target)) : null}
      {shell && (mac || desktopCopiesFiles()) && target.source.read ? copyRow(t('copyFile'), () => copyFile(target)) : null}
      <Separator />
      <Item
        onClick={() => {
          track('deliverable_downloaded', { scope: 'one' });
          run(() => downloadTarget(target));
        }}
      >
        <DownloadIcon />
        {t('download')}
      </Item>
      {shell && target.source.read ? (
        <Item onClick={() => run(() => downloadTarget(target, { saveAs: true }))}>
          <DownloadIcon />
          {t('downloadAs')}
        </Item>
      ) : null}
      {local ? (
        <Item onClick={() => run(() => revealDesktopFile(local.id))}>
          <FolderOpenIcon />
          {t(revealKey())}
        </Item>
      ) : null}
      {shell && mac && target.source.read ? (
        <Item onClick={() => run(() => shareFile(target))}>
          <ShareNetworkIcon />
          {t('share')}
        </Item>
      ) : null}
    </>
  );
}

/** What the menu of a picture works on. */
export interface ImageMenuTarget {
  copy: () => Promise<void>;
  save: () => Promise<void>;
  /** Its place on the agent's computer. Null: it has none (a pasted picture). */
  path: string | null;
  name: string | null;
  /** Its own id on this computer, once saved. */
  localId?: string;
  reveal: () => Promise<void>;
  /** Its bytes, for a message box that takes them. */
  read: () => Promise<Blob>;
  /** Its file is on the computer of another session than the open one. */
  foreign?: boolean;
  /** The element it shows in: the message box nearest to it is the one it attaches to. */
  anchor: Element | null;
}

/**
 * The menu of every picture: take the picture, and in the desktop app copy
 * where it is or show it in the file manager. Words only: no row has an icon.
 */
export function ImageMenuRows({ image }: { image: ImageMenuTarget }) {
  const t = useTranslations('fileActions');
  const tImage = useTranslations('imageMenu');
  const run = useFileAction();
  const { path, name, localId } = image;
  const relative = path ? relativeFilePath(path) : null;
  // In the full view, the box is the one beside the message it was opened from.
  const viewer = useContext(ViewerOriginContext);
  const context = { name: name ?? 'image.png', path, foreign: image.foreign, read: image.read };
  const box = contextBoxFor(viewer ? viewer.anchor() : image.anchor, context);
  const copyText = (label: string, copy: () => Promise<unknown>) => (
    <CopyMenuItem Item={ContextMenuItem} copy={copy} onError={(error) => run(() => Promise.reject(error))}>
      {label}
    </CopyMenuItem>
  );
  const write = (text: string) => navigator.clipboard.writeText(text);
  return (
    <>
      <CopyMenuItem Item={ContextMenuItem} copy={image.copy} onError={() => errorToast(tImage('imageCopyFailed'))}>
        {tImage('copyImage')}
      </CopyMenuItem>
      <ContextMenuItem onSelect={() => void image.save().catch(() => errorToast(tImage('imageSaveFailed')))}>
        {tImage('saveImage')}
      </ContextMenuItem>
      {box ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={() => {
              viewer?.close();
              box.add(context);
            }}
          >
            {tImage('attachAsContext')}
          </ContextMenuItem>
        </>
      ) : null}
      {/* A path means something beside a file system: the desktop app only. */}
      {isDesktop() && (path || name) ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuSub>
            <ContextMenuSubTrigger>{tImage('copy')}</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              {/* Saved to this computer: its real place here. Any other: its place on the agent's computer. */}
              {path ? copyText(t('copyAbsolutePath'), () => (localId ? copyDesktopFilePath(localId) : write(absoluteFilePath(path)))) : null}
              {relative ? copyText(t('copyRelativePath'), () => write(relative)) : null}
              {name ? copyText(tImage('filename'), () => write(name)) : null}
            </ContextMenuSubContent>
          </ContextMenuSub>
        </>
      ) : null}
      {desktopHasFiles() ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => run(image.reveal)}>{t(revealKey())}</ContextMenuItem>
        </>
      ) : null}
    </>
  );
}

/** The open session's own files, awake or parked (`files/runtime/file-source.tsx`). */
const workspaceSourceId = 'sandbox-workspace';

/** An image file as its menu acts on it. Null: not an image, or its bytes cannot be read here. */
function imageOf(target: FileTarget, anchor: Element | null): ImageMenuTarget | null {
  const { read } = target.source;
  if (!read || !imageType(target.name)) return null;
  const save = () => downloadTarget(target);
  return {
    copy: () => copyTargetImage(target),
    save,
    path: target.path,
    name: target.name,
    localId: downloadOf(target)?.id,
    reveal: () => showInFolder(fileKey(target), save),
    read: () => read(target.path),
    foreign: !target.source.id.startsWith(workspaceSourceId),
    anchor,
  };
}

/** The menu's rows, mounted when it opens: a picture has its own short set. */
function CardRows({ target, onOpen, anchor }: { target: FileTarget; onOpen?: () => void; anchor: Element | null }) {
  const image = imageOf(target, anchor);
  return image ? <ImageMenuRows image={image} /> : <FileMenuRows target={target} onOpen={onOpen} />;
}

/**
 * A file's right-click menu, around the element that shows it. `everyRow`: an
 * image gets the full file menu too (the file viewer's title).
 */
export function FileContextMenu({ target, onOpen, everyRow, children }: { target: FileTarget; onOpen?: () => void; everyRow?: boolean; children: ReactNode }) {
  const [anchor, setAnchor] = useState<Element | null>(null);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild onContextMenu={(event) => setAnchor(event.currentTarget)}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent>
        {everyRow ? <FileMenuRows target={target} onOpen={onOpen} /> : <CardRows target={target} onOpen={onOpen} anchor={anchor} />}
      </ContextMenuContent>
    </ContextMenu>
  );
}

