"use client";

/**
 * "What changed", preview first: each output a change leaves at its head is a
 * tile with the real first page, slide, sheet or image, cropped to 4:3, and
 * its type icon and file name under it; the full path is the tile's title. A tile opens the
 * full-screen preview (`ChangeOutputPreview`) at that file.
 *
 * The thumbnail is the same `FileContentRenderer` the full-screen preview
 * uses, fed by the same git-ref source (`GET /files/raw` at the head), drawn
 * larger and scaled down inside a frame that takes no pointer events. It
 * mounts when the tile nears the viewport. An HTML file renders from its text
 * in a frame with an empty sandbox: no scripts, no same origin.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "../../i18n";
import { ProjectFilesProvider } from "../../files/project/context";
import { useProjectFileSource } from "../../files/project/file-source";
import { FileContentRenderer } from "../../files/viewer/file-content-renderer";
import {
  FileSourceProvider,
  type FileSource,
} from "../../files/viewer/file-source";
import { FileTypeIcon } from "../../icons/file-type-icon";
import { cn } from "../../internal/lib/utils";
import { splitPath } from "../../changes";
import { ArrowsOutSimpleIcon as ArrowsOutSimple } from "@phosphor-icons/react";

/** At most this many tiles; past it the last cell is "+N more". */
export const OUTPUT_TILES = 6;

/** The thumbnail draws its content at 1 / SCALE of the frame, then scales it down. */
const SCALE = 0.55;

const PREVIEWABLE = new Set([
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "xls",
  "csv",
  "tsv",
  "html",
  "htm",
  "md",
  "markdown",
  "txt",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
]);

/** True when a tile can draw the file: a document, a sheet, slides, a page, text or an image. */
export function isPreviewableOutput(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 && PREVIEWABLE.has(name.slice(dot + 1));
}

/**
 * Types "What changed" shows as a picture: documents, slides, sheets, web
 * pages and images. The Changes list leaves them out; their diff is bytes or
 * markup nobody reads. Markdown and text stay in Changes: their diff reads.
 */
const PREVIEWED_TYPES = new Set([
  'pdf',
  'doc',
  'docx',
  'odt',
  'rtf',
  'ppt',
  'pptx',
  'odp',
  'key',
  'xls',
  'xlsx',
  'ods',
  'csv',
  'tsv',
  'html',
  'htm',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'heic',
  'bmp',
]);

/** True when What changed shows this file as a picture, so Changes need not list it. */
export function isPreviewedType(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 && PREVIEWED_TYPES.has(name.slice(dot + 1));
}

const isHtml = (path: string) => /\.html?$/i.test(path);

/**
 * The part of a viewer that is the file itself, for a viewer that draws more
 * than the file. The slides viewer draws a slide rail and a status bar around
 * the slide: the tile zooms onto the first slide.
 */
const FOCUS: { test: RegExp; selector: string }[] = [
  { test: /\.pptx$/i, selector: '[data-pptx-viewport] [role="region"]' },
];

/**
 * Zooms the scaled content (`zoomRef`) so the element `selector` names fills
 * the frame's width, centred top to bottom. Calls `onFit` once it has. With
 * no selector it does nothing and reports fitted at once.
 */
function useFocusZoom(
  frameRef: React.RefObject<HTMLElement | null>,
  zoomRef: React.RefObject<HTMLElement | null>,
  selector: string | null,
  ready: boolean,
) {
  const [fitted, setFitted] = useState(selector === null);
  useEffect(() => {
    const frame = frameRef.current;
    const zoom = zoomRef.current;
    if (!selector || !ready || !frame || !zoom) return;
    const fit = () => {
      const target = zoom.querySelector<HTMLElement>(selector);
      if (!target) return false;
      zoom.style.transform = "";
      const box = frame.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.width < 1 || box.width < 1) return false;
      const k = box.width / rect.width;
      const top = Math.max(0, (box.height - rect.height * k) / 2);
      zoom.style.transformOrigin = "0 0";
      zoom.style.transform = `translate(0px, ${top}px) scale(${k}) translate(${box.left - rect.left}px, ${box.top - rect.top}px)`;
      setFitted(true);
      return true;
    };
    // The viewer lays the slide out after it parses: fit when it appears,
    // and once more after it settles.
    const observer = new MutationObserver(() => {
      if (fit()) observer.disconnect();
    });
    if (!fit()) observer.observe(zoom, { childList: true, subtree: true });
    const settle = window.setTimeout(fit, 800);
    return () => {
      observer.disconnect();
      window.clearTimeout(settle);
    };
  }, [frameRef, zoomRef, selector, ready]);
  return fitted;
}

export interface OutputTileFile {
  /** The path the agent named (the tile's key and title). */
  path: string;
  /** The diff path the preview opens. */
  target: string;
}

export function OutputTiles({
  files,
  projectId,
  headRef,
  onOpen,
  max = OUTPUT_TILES,
  className,
}: {
  files: OutputTileFile[];
  projectId: string;
  headRef: string;
  onOpen: (path: string) => void;
  /** At most this many cells; past it the last cell is "+N more". */
  max?: number;
  /** The grid's columns, when the default (2, then 3 when wide) does not fit. */
  className?: string;
}) {
  const tOutcome = useTranslations("hardcodedUi.reviewOutcome");
  const overflow = files.length > max;
  const shown = overflow ? files.slice(0, max - 1) : files;
  const rest = files.length - shown.length;
  return (
    <div className="@container">
      <ul
        data-output-tiles=""
        className={cn("grid grid-cols-2 gap-x-3 gap-y-4 @2xl:grid-cols-3", className)}
      >
        {shown.map((file) => (
          <li key={file.path}>
            <OutputTile
              file={file}
              projectId={projectId}
              headRef={headRef}
              onOpen={onOpen}
            />
          </li>
        ))}
        {rest > 0 ? (
          <li>
            <button
              type="button"
              data-output-more=""
              onClick={() => onOpen(files[shown.length].target)}
              className="group focus-visible:ring-ring block w-full rounded-lg text-left focus-visible:ring-2 focus-visible:outline-none"
            >
              <span className="bg-muted text-muted-foreground group-hover:text-foreground duration-fast relative flex aspect-4/3 items-center justify-center rounded-lg border text-sm font-medium tabular-nums transition-colors">
                {tOutcome("moreOutputs", { count: rest })}
              </span>
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function OutputTile({
  file,
  projectId,
  headRef,
  onOpen,
}: {
  file: OutputTileFile;
  projectId: string;
  headRef: string;
  onOpen: (path: string) => void;
}) {
  const tOutcome = useTranslations("hardcodedUi.reviewOutcome");
  const { name } = splitPath(file.path);
  const frameRef = useRef<HTMLSpanElement>(null);
  // Mount the renderer once the tile nears the viewport; never unmount it.
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    const el = frameRef.current;
    if (near || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return (
    // The tile is a div with one button laid over it: a sheet or deck
    // thumbnail draws its own tabs and buttons, and a button cannot hold one.
    <div
      data-output-file={file.path}
      title={file.path}
      className="group relative flex w-full min-w-0 flex-col gap-2"
    >
      <span
        ref={frameRef}
        inert
        className="bg-muted relative block aspect-4/3 w-full overflow-hidden rounded-lg border"
      >
        {near && projectId && headRef ? (
          <ProjectFilesProvider value={{ projectId, ref: headRef }}>
            <TileThumbnail path={file.target} name={name} />
          </ProjectFilesProvider>
        ) : (
          <TilePlaceholder name={name} />
        )}
        {/* Hover is colour only: a tint over the page. */}
        <span
          aria-hidden
          className="bg-hover duration-fast pointer-events-none absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100"
        />
      </span>
      <span aria-hidden className="flex min-w-0 items-center gap-2 text-sm">
        {/* -ml-0.5: the page sits 2.5 of 16 units inside its box; this puts its
            edge on the frame's edge. */}
        <FileTypeIcon name={name} className="-ml-0.5 size-5" />
        <span className="text-foreground min-w-0 truncate font-medium">
          {name}
        </span>
      </span>
      <button
        type="button"
        data-output-preview=""
        aria-label={tOutcome("previewFile", { name })}
        onClick={() => onOpen(file.target)}
        className="focus-visible:ring-ring absolute inset-0 rounded-lg focus-visible:ring-2 focus-visible:outline-none"
      />
    </div>
  );
}

/** The type's icon, centred on the muted frame: while the file loads and when it cannot draw. */
function TilePlaceholder({ name }: { name: string }) {
  return (
    <span
      data-tile-placeholder=""
      className="absolute inset-0 flex items-center justify-center"
    >
      <FileTypeIcon name={name} className="size-8" />
    </span>
  );
}

function TileThumbnail({
  path,
  name,
  scale = SCALE,
}: {
  path: string;
  name: string;
  /** The content draws at 1 / scale of the frame, then scales down. */
  scale?: number;
}) {
  const projectSource = useProjectFileSource();
  // Read only, and no header: a thumbnail shows the file and nothing else.
  const source = useMemo<FileSource>(
    () => ({
      ...projectSource,
      id: "change-head-tile",
      editablePreview: false,
      save: undefined,
    }),
    [projectSource],
  );
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  const frameRef = useRef<HTMLSpanElement>(null);
  const zoomRef = useRef<HTMLSpanElement>(null);
  const focus = FOCUS.find((f) => f.test.test(path))?.selector ?? null;
  const fitted = useFocusZoom(
    frameRef,
    zoomRef,
    focus,
    status === "ready" && !failed,
  );
  const shown = status === "ready" && !failed && fitted;
  const scaled = {
    width: `${100 / scale}%`,
    height: `${100 / scale}%`,
    transform: `scale(${scale})`,
    transformOrigin: "top left",
  } as const;
  return (
    <>
      <span
        aria-hidden
        // Nothing in the thumbnail takes focus or a click.
        inert
        ref={frameRef}
        data-tile-thumbnail={path}
        className={cn(
          "bg-background pointer-events-none absolute inset-0 overflow-hidden select-none",
          !shown && "opacity-0",
        )}
      >
        <span ref={zoomRef} className="absolute inset-0 block">
          <span className="absolute top-0 left-0 block" style={scaled}>
            {isHtml(path) ? (
              <HtmlThumbnail source={source} path={path} onStatus={setStatus} />
            ) : (
              <FileSourceProvider value={source}>
                <FileContentRenderer
                  filePath={path}
                  showHeader={false}
                  readOnly
                  compact
                  imageControls="none"
                  onStatusChange={setStatus}
                  errorFallback={() => <TileFailed onFail={fail} />}
                />
              </FileSourceProvider>
            )}
          </span>
        </span>
      </span>
      {shown ? null : <TilePlaceholder name={name} />}
    </>
  );
}

/** Reports a renderer error once, from an effect: the placeholder then stays. */
function TileFailed({ onFail }: { onFail: () => void }) {
  useEffect(() => onFail(), [onFail]);
  return null;
}

/**
 * An HTML output as a picture of the page: its text in a frame with an empty
 * sandbox, so the page runs no script and has an opaque origin.
 */
function HtmlThumbnail({
  source,
  path,
  onStatus,
}: {
  source: FileSource;
  path: string;
  onStatus: (status: "loading" | "ready" | "error") => void;
}) {
  const { data, isLoading, error } = source.useFileContent(path);
  const html = data && data.type === "text" ? data.content : null;
  useEffect(() => {
    onStatus(
      error || (!isLoading && html === null)
        ? "error"
        : isLoading
          ? "loading"
          : "ready",
    );
  }, [onStatus, error, isLoading, html]);
  if (html === null) return null;
  return (
    <iframe
      data-tile-html=""
      title={path}
      srcDoc={html}
      sandbox=""
      referrerPolicy="no-referrer"
      tabIndex={-1}
      className="bg-background block size-full border-0"
    />
  );
}

/**
 * One output shown large, as the change's page shows its main output: the
 * real first page, slide, sheet, image or web page in a muted frame, and a
 * caption row under it with the type icon, the name, a short fact and an
 * Expand button that opens the full preview. A video plays in place.
 */
export function OutputHero({
  file,
  projectId,
  headRef,
  onOpen,
  meta,
  playable = false,
  frameClassName,
}: {
  file: OutputTileFile;
  projectId: string;
  headRef: string;
  onOpen: (path: string) => void;
  /** A short fact after the name: "PDF", "Web page", "+212". */
  meta?: React.ReactNode;
  /** A video or sound: the player takes clicks; the frame does not open the preview. */
  playable?: boolean;
  /** The frame's height or ratio. Default: a page-height frame. */
  frameClassName?: string;
}) {
  const tOutcome = useTranslations("hardcodedUi.reviewOutcome");
  const { name } = splitPath(file.path);
  return (
    <figure
      data-output-hero={file.path}
      title={file.path}
      className="bg-card overflow-hidden rounded-xl border"
    >
      <div
        className={cn(
          "group bg-muted relative w-full overflow-hidden",
          playable ? "aspect-video max-h-[50dvh]" : "h-96",
          frameClassName,
        )}
      >
        {projectId && headRef ? (
          <ProjectFilesProvider value={{ projectId, ref: headRef }}>
            {playable ? (
              <PlayableOutput path={file.target} />
            ) : (
              <TileThumbnail path={file.target} name={name} scale={0.8} />
            )}
          </ProjectFilesProvider>
        ) : (
          <TilePlaceholder name={name} />
        )}
        {playable ? null : (
          <>
            <span
              aria-hidden
              className="bg-hover duration-fast pointer-events-none absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100"
            />
            <button
              type="button"
              data-output-preview=""
              aria-label={tOutcome("previewFile", { name })}
              onClick={() => onOpen(file.target)}
              className="focus-visible:ring-ring absolute inset-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            />
          </>
        )}
      </div>
      <figcaption className="flex h-10 items-center gap-2 border-t pr-1.5 pl-3 text-sm">
        <FileTypeIcon name={name} className="size-4 shrink-0" />
        <span className="text-foreground min-w-0 truncate font-medium">{name}</span>
        {meta ? (
          <span className="text-muted-foreground shrink-0 tabular-nums">{meta}</span>
        ) : null}
        <button
          type="button"
          data-output-expand=""
          aria-label={tOutcome("previewFile", { name })}
          title={tOutcome("previewFile", { name })}
          onClick={() => onOpen(file.target)}
          className="text-muted-foreground hover:text-foreground hover:bg-hover focus-visible:ring-ring duration-fast ml-auto flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:ring-2 focus-visible:outline-none"
        >
          <ArrowsOutSimple aria-hidden className="size-4" />
        </button>
      </figcaption>
    </figure>
  );
}

/** A video or sound at the change's head, with its own controls. */
function PlayableOutput({ path }: { path: string }) {
  const projectSource = useProjectFileSource();
  const source = useMemo<FileSource>(
    () => ({ ...projectSource, id: "change-head-player", editablePreview: false, save: undefined }),
    [projectSource],
  );
  return (
    <div data-output-player={path} className="absolute inset-0 flex items-center justify-center">
      <FileSourceProvider value={source}>
        <FileContentRenderer filePath={path} showHeader={false} readOnly compact />
      </FileSourceProvider>
    </div>
  );
}

/**
 * A small square picture of one output, for a sample strip: the image itself,
 * or the type icon while it loads. Opens the preview at that file.
 */
export function OutputThumb({
  file,
  projectId,
  headRef,
  onOpen,
  overlay,
}: {
  file: OutputTileFile;
  projectId: string;
  headRef: string;
  onOpen: (path: string) => void;
  /** Drawn over the picture: "+2,410" on the last cell. */
  overlay?: React.ReactNode;
}) {
  const tOutcome = useTranslations("hardcodedUi.reviewOutcome");
  const { name } = splitPath(file.path);
  return (
    <button
      type="button"
      data-output-thumb={file.path}
      title={file.path}
      aria-label={tOutcome("previewFile", { name })}
      onClick={() => onOpen(file.target)}
      className="group bg-muted focus-visible:ring-ring relative block aspect-square w-full overflow-hidden rounded-lg border focus-visible:ring-2 focus-visible:outline-none"
    >
      <span inert className="absolute inset-0 block">
        {projectId && headRef ? (
          <ProjectFilesProvider value={{ projectId, ref: headRef }}>
            <TileThumbnail path={file.target} name={name} scale={0.5} />
          </ProjectFilesProvider>
        ) : (
          <TilePlaceholder name={name} />
        )}
      </span>
      {overlay ? (
        <span className="bg-foreground/55 text-background absolute inset-0 flex items-center justify-center text-sm font-medium tabular-nums">
          {overlay}
        </span>
      ) : (
        <span
          aria-hidden
          className="bg-hover duration-fast pointer-events-none absolute inset-0 opacity-0 transition-opacity group-hover:opacity-100"
        />
      )}
    </button>
  );
}
