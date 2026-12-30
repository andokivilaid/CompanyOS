'use client';

import { useCallback, useState, type ReactNode } from 'react';

import { useFileAction } from '../../files/actions/file-action';
import { FileContextMenu } from '../../files/actions/file-menu';
import { downloadTarget, downloadTargetsAsZip, type FileTarget } from '../../files/actions/file-operations';
import { sessionFileLink } from '../../files/actions/file-paths';
import { useDragOut } from '../../files/actions/use-drag-out';
import { useElementWidth } from '../../files/renderers/shared/document-viewer-sidebar';
import { workspaceFileSource } from '../../files/runtime/file-source';
import { NO_OWNER, useSessionFileSource } from '../../files/runtime/session-file-source';
import type { FileSource } from '../../files/viewer/file-source';
import { useNearViewport } from '../../hooks/use-near-viewport';
import { useTranslations } from '../../i18n';
import { FileTypeIcon } from '../../icons/file-type-icon';
import { DownloadIcon } from '../../icons/download';
import { postedFileOwner, useFilePreview } from '../../internal/stores/file-preview-store';
import { track } from '../../lib/telemetry';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { type GalleryBox, galleryBoxes, tileRatio } from './gallery-rows';
import { imagePathProps } from '../../lib/image-path';
import { MediaViewer, type MediaSource, type MediaViewerItem } from './media-viewer';
import { useFileImage } from './use-file-image';

export interface GalleryImage {
  key: string;
  path: string;
  /** One quiet word on the picture ("Updated"). */
  note?: string;
}

interface Tile extends GalleryImage {
  name: string;
  source: FileSource;
  target: FileTarget;
}

/** The width before the first measure: a chat column on a laptop. */
const USUAL_WIDTH = 560;

/** The shapes already measured, so a chat opened again holds its place from the first frame. */
const measured = new Map<string, number>();
const shapeKey = (tile: Tile) => `${tile.source.id}\n${tile.path}`;

/**
 * The pictures of one message, side by side in rows, each in its own shape. A
 * press opens the full view of all of them; hovering one offers its download.
 */
export function ImageGallery({ images, className }: { images: readonly GalleryImage[]; className?: string }) {
  const t = useTranslations('mediaViewer');
  const { openInPanel, owner: posted } = useFilePreview();
  // A `/workspace` file is on the computer of the session that posted it; a Drive file is the page's own read.
  const ownerSource = useSessionFileSource(posted ?? NO_OWNER, 'skip');
  const tiles = images.map((image): Tile => {
    const owner = postedFileOwner(image.path, posted);
    const source = owner ? ownerSource : workspaceFileSource;
    const name = image.path.split('/').pop() || image.path;
    return { ...image, name, source, target: { path: image.path, name, source, link: owner ? sessionFileLink(owner, image.path) : null } };
  });

  const [nearRef, near] = useNearViewport<HTMLDivElement>();
  const [boxRef, width] = useElementWidth<HTMLDivElement>();
  const [openKey, setOpenKey] = useState<string | null>(null);
  // The rows are laid out once every picture has said its shape, so they move one time and not once per picture.
  // Each holds the address it drew from (null: it cannot be drawn), so the full view shows it at once.
  const [settled, setSettled] = useState<ReadonlyMap<string, string | null>>(new Map());
  const settle = useCallback((key: string, src: string | null, ratio?: number) => {
    if (ratio) measured.set(key, ratio);
    setSettled((now) => (now.get(key) === src ? now : new Map(now).set(key, src)));
  }, []);
  const ready = tiles.every((tile) => settled.has(shapeKey(tile)) || measured.has(shapeKey(tile)));
  const { boxes, height } = galleryBoxes(tiles.map((tile) => tileRatio(ready ? measured.get(shapeKey(tile)) : undefined)), width || USUAL_WIDTH);

  const items = tiles.map((tile): MediaViewerItem => {
    const src = settled.get(shapeKey(tile));
    return {
      key: tile.key,
      name: tile.name,
      kind: 'image',
      path: tile.path,
      source: src ? { src } : (draw) => <FileImage key={tile.source.id} tile={tile}>{draw}</FileImage>,
      onDownload: () => downloadTarget(tile.target),
      onOpenInPanel: () => openInPanel(tile.path),
    };
  });

  return (
    <div ref={nearRef} className={cn('flex w-full min-w-0 flex-col items-start gap-1', className)}>
      {/* Placed by hand, not in row elements: a picture that changes rows is not mounted again. */}
      <div ref={boxRef} className="relative w-full" style={{ height }}>
        {tiles.map((tile, at) => (
          <GalleryTile
            key={`${tile.key}\n${tile.source.id}`}
            tile={tile}
            box={boxes[at]!}
            near={near}
            onSettled={settle}
            onOpen={() => setOpenKey(tile.key)}
          />
        ))}
      </div>
      {tiles.length > 1 ? <DownloadAll tiles={tiles} label={t('downloadAll')} /> : null}
      <MediaViewer items={items} openKey={openKey} onOpenKeyChange={setOpenKey} />
    </div>
  );
}

function FileImage({ tile, children }: { tile: Tile; children: (source: MediaSource) => ReactNode }) {
  return children(useFileImage(tile.source, tile.path, true));
}

function GalleryTile({
  tile,
  box,
  near,
  onSettled,
  onOpen,
}: {
  tile: Tile;
  box: GalleryBox;
  near: boolean;
  onSettled: (key: string, src: string | null, ratio?: number) => void;
  onOpen: () => void;
}) {
  const t = useTranslations('mediaViewer');
  const { src, failed } = useFileImage(tile.source, tile.path, near);
  // Which address drew or did not, so a new one starts over.
  const [drawn, setDrawn] = useState<{ src: string; ok: boolean } | null>(null);
  const outcome = drawn && drawn.src === src ? drawn.ok : null;
  const broken = failed || outcome === false;
  const key = shapeKey(tile);
  return (
    <FileContextMenu target={tile.target}>
      <div
        {...imagePathProps(tile.path)}
        {...useDragOut(tile.target)}
        className="group/picture bg-muted absolute overflow-hidden rounded-lg"
        style={box}
      >
        {src && !broken ? (
          // eslint-disable-next-line @next/next/no-img-element -- a blob URL of the Agent's own file
          <img
            src={src}
            alt=""
            draggable={false}
            onLoad={({ currentTarget: image }) => {
              setDrawn({ src, ok: true });
              onSettled(key, src, image.naturalWidth && image.naturalHeight ? image.naturalWidth / image.naturalHeight : undefined);
            }}
            onError={() => {
              setDrawn({ src, ok: false });
              onSettled(key, null);
            }}
            className={cn('duration-normal size-full object-cover object-top transition-opacity ease-out', outcome ? 'opacity-100' : 'opacity-0')}
          />
        ) : null}
        {broken ? (
          <Broken tile={tile} onSettled={onSettled} />
        ) : outcome === null ? (
          <span className="absolute inset-0 grid place-items-center">
            <Loading className="text-muted-foreground" />
          </span>
        ) : null}
        <button
          type="button"
          title={tile.name}
          aria-label={t('open', { name: tile.name })}
          onClick={onOpen}
          // The hairline keeps a white screenshot apart from a white page.
          className="ring-foreground/10 focus-visible:ring-ring absolute inset-0 cursor-zoom-in rounded-[inherit] ring-1 outline-none ring-inset focus-visible:ring-2"
        />
        {tile.note ? (
          <span className="bg-background text-muted-foreground pointer-events-none absolute bottom-1.5 left-1.5 rounded-md px-1.5 text-xs">{tile.note}</span>
        ) : null}
        <span className="duration-normal absolute top-1.5 right-1.5 opacity-0 transition-opacity ease-out group-focus-within/picture:opacity-100 group-hover/picture:opacity-100 pointer-coarse:opacity-100">
          <DownloadOne tile={tile} />
        </span>
      </div>
    </FileContextMenu>
  );
}

/** A picture that cannot be drawn keeps its place, and says which file it is. */
function Broken({ tile, onSettled }: { tile: Tile; onSettled: (key: string, src: null) => void }) {
  const key = shapeKey(tile);
  const settled = useCallback((node: HTMLSpanElement | null) => void (node && onSettled(key, null)), [key, onSettled]);
  return (
    <span ref={settled} className="text-muted-foreground absolute inset-0 flex flex-col items-center justify-center gap-2 p-3 text-xs">
      <FileTypeIcon name={tile.name} className="size-6" />
      <span className="max-w-full truncate">{tile.name}</span>
    </span>
  );
}

/** Runs a download once at a time; its failure is a toast. */
function useDownload(work: () => Promise<void>, count?: number) {
  const run = useFileAction();
  const [busy, setBusy] = useState(false);
  const start = () => {
    setBusy(true);
    track('deliverable_downloaded', count ? { scope: 'all', count } : { scope: 'one' });
    run(() => work().finally(() => setBusy(false)));
  };
  return { busy, start };
}

function DownloadOne({ tile }: { tile: Tile }) {
  const t = useTranslations('mediaViewer');
  const { busy, start } = useDownload(() => downloadTarget(tile.target));
  const label = t('downloadName', { name: tile.name });
  return (
    <Hint label={label} side="top">
      <Button variant="secondary" size="icon-xs" aria-label={label} aria-busy={busy} disabled={busy} onClick={start}>
        {busy ? <Loading /> : <DownloadIcon />}
      </Button>
    </Hint>
  );
}

function DownloadAll({ tiles, label }: { tiles: readonly Tile[]; label: string }) {
  const { busy, start } = useDownload(() => downloadTargetsAsZip(tiles.map((tile) => tile.target), 'images'), tiles.length);
  return (
    <Button variant="ghost" className="text-muted-foreground" aria-busy={busy} disabled={busy} onClick={start}>
      {busy ? <Loading /> : <DownloadIcon />}
      {label}
    </Button>
  );
}
