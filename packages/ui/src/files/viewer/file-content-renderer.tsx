'use client';

import { imagePathProps } from '../../lib/image-path';
import { useTranslations } from '../../i18n';

import { ErrorBoundary } from '../../primitives/error-boundary';
import { CodeEditor } from '../editor/lazy-code-editor';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import Loading from '../../primitives/loading';
import { ImageUnavailable } from '../renderers/image-frame';
import { StatusDot } from '../../primitives/status';
import { MermaidDiagram } from '../renderers/mermaid/mermaid-diagram';
import { cn } from '../../lib/utils';
import { errorToast, successToast } from '../../primitives/toast';
import { toSandboxAbsolutePath } from '@kortix/sdk';
import { filesScopeId, FilesScopeChangedError, sessionDriveMountPath, useSessionFilesScopeId } from '../../internal/files/session-drive-files';
import {
  WarningIcon as AlertTriangle,
  BracketsCurlyIcon as Braces,
  CheckIcon as Check,
  WarningCircleIcon as CircleAlert,
  CodeIcon as Code,
  EyeIcon as Eye,
  GitDiffIcon as FileDiff,
  FileXIcon as FileWarning,
  FileXIcon as FileX,
  GlobeIcon as Globe,
  ArrowCounterClockwiseIcon as RotateCcw,
  FloppyDiskIcon as Save,
} from '@phosphor-icons/react';
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type Variant } from 'motion/react';
import { useReducedMotion } from '../../internal/hooks/use-reduced-motion';
import { Disclosure, DisclosureContent } from '../../primitives/disclosure';
// Direct module import, not the feature barrel: the barrel re-exports THIS file.
import { HtmlDocumentFrame, HtmlPreview } from './html-preview';
import { useSessionIds } from '../../providers/session-ids';
import { JsonTreeView } from './json-tree-view';
import { FileHeader } from './file-header';
import { MediaLoadFailed } from './media-load-failed';
import { type LastSaves, useFileContentState } from './use-file-content-state';
import { type FileCaption, useFileCaption } from '../../internal/stores/file-preview-store';
import { DownloadIcon } from '../../icons/download';

// ---------------------------------------------------------------------------
// Lazy-load heavy renderers to keep initial bundle small
// ---------------------------------------------------------------------------


const MarkdownDoc = lazy(() => import('../../markdown/doc-editor/markdown-doc').then((m) => ({ default: m.MarkdownDoc })));
const MarkdownWithFrontmatter = lazy(() => import('../../markdown/markdown-frontmatter').then((m) => ({ default: m.MarkdownWithFrontmatter })));
const PdfRenderer = lazy(() =>
  import('../renderers/pdf/pdf-renderer').then((m) => ({ default: m.PdfRenderer })),
);
const DocxRenderer = lazy(() =>
  import('../renderers/docx/docx-renderer').then((m) => ({ default: m.DocxRenderer })),
);
const VideoRenderer = lazy(() =>
  import('../renderers/video-renderer').then((m) => ({ default: m.VideoRenderer })),
);
const CsvRenderer = lazy(() =>
  import('../renderers/csv/csv-renderer').then((m) => ({ default: m.CsvRenderer })),
);
const XlsxRenderer = lazy(() =>
  import('../renderers/xlsx/xlsx-renderer').then((m) => ({ default: m.XlsxRenderer })),
);
const PptxRenderer = lazy(() =>
  import('../renderers/pptx-renderer').then((m) => ({ default: m.PptxRenderer })),
);
const ImageRenderer = lazy(() =>
  import('../renderers/image-renderer').then((m) => ({ default: m.ImageRenderer })),
);
const SqliteRenderer = lazy(() =>
  import('../renderers/sqlite-renderer').then((m) => ({
    default: m.SqliteRenderer,
  })),
);
const ZipRenderer = lazy(() =>
  import('../renderers/zip/zip-renderer').then((m) => ({ default: m.ZipRenderer })),
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Spinner placeholder used inside <Suspense> for lazy-loaded renderers. */
function RendererFallback() {
  return (
    <div className="flex h-full items-center justify-center">
      <Loading className="text-muted-foreground h-4 w-4" />
    </div>
  );
}

/** kortix-brand `motion.easing.out`: enter and exit. */
const EASE_OUT = [0, 0, 0.2, 1] as const;

/**
 * The caption's disclosure motion (kortix-brand motion.md: a disclosure is
 * `duration-moderate`, ease-out; the exit runs faster, at `duration-normal`).
 * Height and opacity together, so the image above shrinks and grows with it.
 * Reduced motion: no transition, the caption is simply there or not.
 */
export function captionMotion(reduceMotion: boolean): { expanded: Variant; collapsed: Variant } {
  const enter = reduceMotion ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT };
  const exit = reduceMotion ? { duration: 0 } : { duration: 0.15, ease: EASE_OUT };
  return {
    expanded: { height: 'auto', opacity: 1, transition: enter },
    collapsed: { height: 0, opacity: 0, transition: exit },
  };
}

/**
 * An image with its caption under it: a generated image's prompt and the model
 * that made it, in a disclosure the viewer's details toggle (ⓘ, the trigger on
 * the zoom shelf, `ImageRenderer` `info`) opens. Only an image opened with a
 * caption has one; any other file renders exactly as without it.
 */
function CaptionedImage({
  caption,
  open,
  onOpenChange,
  children,
}: {
  caption: FileCaption | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const reduceMotion = !!useReducedMotion();
  const variants = useMemo(() => captionMotion(reduceMotion), [reduceMotion]);
  if (!caption) return <>{children}</>;
  return (
    <Disclosure open={open} onOpenChange={onOpenChange} variants={variants} className="flex h-full min-h-0 flex-col">
      {/* flex-1: the image area takes what the caption leaves, frame by frame. */}
      <div className="min-h-0 flex-1">{children}</div>
      <DisclosureContent className="shrink-0">
        <div data-file-caption="" className="border-border max-h-32 overflow-y-auto border-t px-4 py-3">
          <p className="text-foreground text-sm text-pretty">{caption.text}</p>
          {caption.model ? <p className="text-muted-foreground mt-1 font-mono text-xs">{caption.model}</p> : null}
        </div>
      </DisclosureContent>
    </Disclosure>
  );
}

/** Shared "file does not exist" UI shown when a file cannot be loaded. */
function FileNotFoundState({ filePath }: { filePath: string }) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="bg-muted/50 flex h-12 w-12 items-center justify-center rounded-md">
        <FileX className="text-muted-foreground h-6 w-6" />
      </div>
      <p className="text-muted-foreground text-sm font-medium">
        {tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.line195JsxTextFileNotFound')}
      </p>
      <p className="text-muted-foreground max-w-sm font-mono text-xs break-all">{filePath}</p>
      <p className="text-muted-foreground max-w-xs text-xs">
        {tHardcodedUi.raw(
          'featuresFilesComponentsFileContentRenderer.line201JsxTextThisFileDoesNotExistOrMayHave',
        )}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// FileContentRenderer — the shared file content rendering component
// ---------------------------------------------------------------------------

export interface FileContentRendererProps {
  /** Path to the file to render */
  filePath: string;
  /** Whether to show the compact header bar with file name, toggles, save/download buttons */
  showHeader?: boolean;
  /** Render the header's edit controls into this host toolbar instead of a
   *  row of their own (`FilePreviewModal`). The host owns the path and Download. */
  headerSlot?: HTMLElement | null;
  /** Additional header actions (rendered after built-in buttons) */
  headerActions?: React.ReactNode;
  /** Callback when unsaved state changes */
  onUnsavedChange?: (hasUnsaved: boolean) => void;
  /** Callback when content is saved */
  onSaved?: () => void;
  /** Additional class name for the root container */
  className?: string;
  /** Custom error UI. When provided, replaces the default error display.
   *  Receives the error message and filePath so callers can render a graceful fallback. */
  errorFallback?: (error: string, filePath: string) => React.ReactNode;
  /** 1-indexed line number to scroll to after mount */
  targetLine?: number | null;
  /** When true, the file is displayed in view-only mode — no editing, no save. */
  readOnly?: boolean;
  /** Controlled markdown preview state — when provided, overrides internal state.
   *  Lets a parent (e.g. file-preview-modal with showHeader=false) put the
   *  preview/source toggle into its own chrome. */
  markdownPreview?: boolean;
  onMarkdownPreviewChange?: (preview: boolean) => void;
  /** The same for an HTML page: rendered or its code. */
  htmlPreview?: boolean;
  onHtmlPreviewChange?: (preview: boolean) => void;
  /**
   * Optional: report load status to the caller. Used by `show` tool cards to
   * hide a dead/renamed file reference (→ 'error') instead of rendering the
   * "file does not exist" state. No effect on the default viewer chrome.
   */
  onStatusChange?: (status: 'loading' | 'ready' | 'error') => void;
  /** The image shelf (zoom, rotate). `'none'` for a thumbnail. Default `'hover'`. */
  imageControls?: 'hover' | 'always' | 'none';
  /** PDF only: start the zoom plugin at fit-to-page instead of the numeric
   *  default. No effect on any other file category. */
  fitOnOpen?: boolean | 'width';
  /** PDF only: search for this text once the file opens. Hits are highlighted and
   *  the first one is scrolled into view (a citation's quote, for example). */
  findText?: string;
  /** Additional class name for the code editor */
  codeEditorEditorClassName?: string;
  /** Bumped by the surface's Refresh control. Remounts the renderers that read
   *  their own bytes (xlsx, sqlite, the HTML frame), which a cache refetch
   *  cannot reach. */
  reloadKey?: number;
  /**
   * A full-screen viewer (the preview modal, the panel's file preview) shows
   * an image's caption under it when it was opened with one (a generated
   * image's prompt and model). Off for every embedded render: a Files grid
   * tile, a `show` card.
   */
  showCaption?: boolean;
  /**
   * Draw the file alone, with no viewer toolbar (PDF, DOCX, XLSX, CSV): a
   * thumbnail of the file, such as a Review output tile.
   */
  compact?: boolean;
  /**
   * An `.xlsx` opens editable in the workbook grid, and Save writes its bytes
   * through the source. Only for a host whose source keeps written bytes
   * intact (a sandbox upload, not a text commit). Never with `readOnly`; an `.xls`
   * stays read-only (Save writes `.xlsx` bytes only).
   */
  editWorkbook?: boolean;
  /**
   * A Markdown file's Preview reads and edits it as a doc (`MarkdownDoc`, the
   * doc artifacts' editor), saved through the header's Save and ⌘S. For the
   * full viewers a person opens a file in (the preview modal, the panel's
   * file preview); every embedded render (a thumbnail, a `show` card, a share
   * page) keeps the light renderer.
   */
  docMarkdown?: boolean;
}

/** What a saved workbook is, for the source that stores it. */
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** One viewer per file: the draft and the chosen view of one never reach the next. What was saved outlives it. */
export function FileContentRenderer(props: FileContentRendererProps) {
  const lastSaves = useState<LastSaves>(() => new Map());
  return <SingleFileRenderer key={props.filePath} {...props} lastSaves={lastSaves} />;
}

function SingleFileRenderer({
  filePath,
  showHeader = true,
  headerSlot,
  headerActions,
  onUnsavedChange,
  onSaved,
  className,
  errorFallback,
  targetLine,
  readOnly = false,
  markdownPreview,
  onMarkdownPreviewChange,
  htmlPreview,
  onHtmlPreviewChange,
  onStatusChange,
  imageControls,
  fitOnOpen = false,
  findText,
  codeEditorEditorClassName,
  reloadKey = 0,
  showCaption = false,
  compact = false,
  editWorkbook = false,
  docMarkdown = false,
  lastSaves,
}: FileContentRendererProps & Pick<Parameters<typeof useFileContentState>[0], 'lastSaves'>) {
  const {
    source, Breadcrumbs, fileContent, isLoading, error, suggests,
    contentRevision, fetchRevision, hasUnsavedChanges, setHasUnsavedChanges, isSaving,
    saveFlash, latestContentRef, discardKey, fileName, isHeicImage,
    language, fileCategory, isMarkdownFile, isMermaidFile, hasPreviewToggle,
    isJsonFile, isHtmlFile, isMarkdownPreview, setIsMarkdownPreview, isJsonTreeView,
    setIsJsonTreeView, isHtmlPreview, setIsHtmlPreview, fileDiagErrorCount, fileDiagWarningCount,
    fileDiagnostics, tHardcodedUi, tI18nHardcoded, blobUrl, rawBlob,
    blobLoading, blobError, sharedImagePath, retrySharedImage, heicImageUrl, heicConverting, displayContent,
    handleDownload, handleSave, handleDiscard, handleEditorChange, imageDataUrl,
    needsBlob, isContentReady, contentError, showLoadingState, isSandboxWaking,
    isNotFound, onMediaError, mediaError, retryMedia, mediaDriveLink,
  } = useFileContentState({
    filePath,
    onSaved,
    readOnly,
    markdownPreview,
    onMarkdownPreviewChange,
    htmlPreview,
    onHtmlPreviewChange,
    onStatusChange,
    targetLine,
    lastSaves,
  });
  const storedCaption = useFileCaption(filePath, source.captionScope);
  const caption = showCaption ? storedCaption : undefined;
  // The caption is hidden until the details toggle opens it; per file, so the next image starts closed.
  const tImageGen = useTranslations('imageGen');
  const [captionOpenFor, setCaptionOpenFor] = useState<string | null>(null);
  const captionOpen = captionOpenFor === filePath;
  const onCaptionOpenChange = (open: boolean) => setCaptionOpenFor(open ? filePath : null);
  const imageInfo = caption ? { pressed: captionOpen, label: tImageGen('details') } : undefined;
  const bytesOnly = !!source.bytesOnly;
  const { projectId, sessionId } = useSessionIds();
  const volumeOwner = source.volumeOwner === 'open' ? (projectId && sessionId ? { projectId, sessionId } : undefined) : source.volumeOwner;
  const htmlAssets = volumeOwner ? { owner: volumeOwner, path: toSandboxAbsolutePath(filePath) } : undefined;
  // The table has no lines: a jump to a line (a content-search match) opens
  // CSV and TSV in the code editor.
  const csvAsTable = fileCategory === 'csv' && !targetLine;
  // `draft`: the bytes the editor's draft was made from; a source that knows their version saves on it, so a newer
  // file (a background read, an agent's write) is refused instead of overwritten. A save that answers the version
  // it wrote moves this draft's condition to it, so the next save of the same draft does not conflict with itself.
  const savedDraft = useRef<{ draft: Blob; revision: string } | null>(null);
  const saveThroughSource = useCallback(
    async (file: File, draft?: Blob | null) => {
      if (!source.save) return source.upload(file, filePath.substring(0, filePath.lastIndexOf('/')) || undefined);
      const revision = draft && savedDraft.current?.draft === draft ? savedDraft.current.revision : draft ? source.versionOf?.(draft) : undefined;
      const result = await source.save(filePath, file, revision);
      const written = result && typeof result === 'object' && 'revision' in result ? result.revision : undefined;
      if (draft && typeof written === 'string') savedDraft.current = { draft, revision: written };
      return result;
    },
    [source, filePath],
  );
  // A drive mount's file (`/drives/…`) is the drive's, not the box's: an upload to the box never reaches it.
  const workbookEditable =
    editWorkbook && !readOnly && /\.xlsx$/i.test(filePath) && !sessionDriveMountPath(filePath);
  // The SQLite viewer's unsaved edits live in its own database in memory; it reports them here.
  const [databaseDirty, setDatabaseDirty] = useState(false);
  const unsaved = hasUnsavedChanges || databaseDirty;
  useEffect(() => {
    onUnsavedChange?.(unsaved);
  }, [unsaved, onUnsavedChange]);
  // While the grid or the database holds unsaved edits, a newer file (an agent's write, a background read) or a
  // Refresh does not replace it: it keeps the bytes it opened, and Save writes the edits on their version. Once
  // saved or discarded, the newest bytes show again.
  const live = { path: filePath, blob: rawBlob, revision: contentRevision, reload: reloadKey };
  const [held, setHeld] = useState(live);
  const holdDraft =
    held.path === filePath &&
    ((workbookEditable && hasUnsavedChanges) || (fileCategory === 'sqlite' && !readOnly && databaseDirty));
  if (!holdDraft && (held.path !== live.path || held.blob !== live.blob || held.revision !== live.revision || held.reload !== live.reload))
    setHeld(live);
  const shown = holdDraft ? held : live;
  const saveDatabase = useCallback((file: File) => saveThroughSource(file, shown.blob), [saveThroughSource, shown.blob]);
  // A read that fails while a draft is held (a background refetch) keeps its editor mounted with its edits; the
  // failure is reported here instead of replacing it.
  const heldReadError = holdDraft ? contentError : null;
  useEffect(() => {
    if (!heldReadError) return;
    errorToast(
      `${tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.line692JsxTextFailedToLoadFile')}: ${heldReadError}`,
    );
  }, [heldReadError, tHardcodedUi]);
  // The grid awaits its bytes before it calls Save: a Save that finds the page on another session than the one it
  // was clicked in stops there (its edits stay unsaved), instead of writing that session's same-named file.
  const clickedScope = useSessionFilesScopeId();
  const saveWorkbook = useCallback(
    async (bytes: Uint8Array<ArrayBuffer>) => {
      try {
        if (filesScopeId() !== clickedScope) throw new FilesScopeChangedError();
        await saveThroughSource(new File([bytes], fileName, { type: XLSX_TYPE }), shown.blob);
        successToast(tI18nHardcoded.raw('i18nComplete.text8d63209935bf'));
      } catch (err) {
        errorToast(
          tHardcodedUi('i18nComplete.texta35cc9aee543', {
            value0: err instanceof Error ? err.message : tI18nHardcoded.raw('i18nComplete.text27c2ccd962c2'),
          }),
        );
        throw err;
      }
    },
    [saveThroughSource, shown.blob, fileName, clickedScope, tHardcodedUi, tI18nHardcoded],
  );

  // ---------------------------------------------------------------------------
  // Shared CodeEditor props — keeps edit & read-only paths DRY
  // ---------------------------------------------------------------------------
  // IMPORTANT: `originalContent` is always fileContent.content. CodeEditor
  // manages its own localContent internally. When the user edits, localContent
  // diverges from savedContent.current. After save + refetch, originalContent
  // updates → CodeEditor's effect syncs savedContent.current → hasChanges
  // clears automatically. `content` is the file too, except while a draft is
  // unsaved: Source then opens on the draft (one written in Preview's doc, or
  // in Source before a trip to Preview), not on the file under it.
  const codeEditorProps = {
    content: hasUnsavedChanges ? latestContentRef.current : (fileContent?.content ?? ''),
    originalContent: fileContent?.content ?? '',
    fileName,
    onSave: readOnly ? undefined : handleSave,
    onChange: readOnly ? undefined : handleEditorChange,
    onUnsavedChange: readOnly ? undefined : setHasUnsavedChanges,
    readOnly,
    showHeader: false,
    fontSize: 'text-sm' as const,
    diagnostics: fileDiagnostics,
    targetLine,
  };

  // The doc's edits are the draft the header's Save and ⌘S write; back to the file's own text, nothing is unsaved.
  const editMarkdown = (next: string) => {
    handleEditorChange(next);
    setHasUnsavedChanges(next !== displayContent);
  };

  const discardLabel: string = tHardcodedUi.raw(
    'featuresFilesComponentsFileContentRenderer.line600JsxAttrTitleDiscardChanges',
  );

  return (
    <div className={cn('flex h-full flex-col', className)}>
      <FileHeader {...{ showHeader, headerSlot, Breadcrumbs, filePath, readOnly, hasUnsavedChanges, saveFlash, fileDiagErrorCount, fileDiagWarningCount, fileContent, isSaving, suggests, handleSave, latestContentRef, discardLabel, handleDiscard, isHtmlFile, isHtmlPreview, setIsHtmlPreview, isJsonFile, isJsonTreeView, setIsJsonTreeView, hasPreviewToggle, isMarkdownPreview, setIsMarkdownPreview, headerActions, handleDownload, blobUrl, rawBlob, tI18nHardcoded, tHardcodedUi }} />

      {/* Content area — readOnly uses overflow-auto so the read-only editor
          (which renders at auto height) can scroll within the fixed-size parent. */}
      <div {...imagePathProps(filePath)} className={cn('flex-1', readOnly ? 'overflow-auto' : 'overflow-hidden')}>
        <ErrorBoundary
          fallback={() => (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
              <div className="bg-destructive/10 flex h-12 w-12 items-center justify-center rounded-md">
                <FileWarning className="text-destructive/50 h-6 w-6" />
              </div>
              <p className="text-muted-foreground text-sm font-medium">
                {tI18nHardcoded.raw(
                  'autoFeaturesFileViewerFileContentRendererJsxTextCouldnT794ae800',
                )}
              </p>
              <p className="text-muted-foreground max-w-sm font-mono text-xs break-all">
                {filePath}
              </p>
              <Button variant="outline" onClick={handleDownload}>
                <DownloadIcon className="mr-1.5 h-3.5 w-3.5" />
                {tI18nHardcoded.raw('i18nComplete.textd6eafe823591')}
              </Button>
            </div>
          )}
        >
          {/* Loading */}
          {showLoadingState && (
            <div className="flex h-full items-center justify-center">
              <Loading className="text-muted-foreground h-4 w-4" />
            </div>
          )}

          {/* Sandbox waking — the workspace is parked or booting; the file
              hooks keep polling and the content replaces this on its own.
              Takes precedence over errorFallback: a waking box is not an
              error, so no surface gets to render it as one. */}
          {contentError && !showLoadingState && isSandboxWaking && !holdDraft && (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
              <Loading className="text-muted-foreground h-4 w-4" />
              <p className="text-muted-foreground text-sm font-medium">
                {tI18nHardcoded.raw('i18nComplete.text5e3de76869f3')}
              </p>
              <p className="text-muted-foreground max-w-sm font-mono text-xs break-all">
                {filePath}
              </p>
              <p className="text-muted-foreground max-w-xs text-xs">
                {tI18nHardcoded.raw('i18nComplete.textd4707c58c4a4')}
              </p>
            </div>
          )}

          {/* Error — never over a workbook holding unsaved edits: the grid stays, and the failure is a toast. */}
          {contentError &&
            !showLoadingState &&
            !isSandboxWaking &&
            !holdDraft &&
            (sharedImagePath && !isNotFound ? (
              // An image never shows the read's raw error text (R38).
              <div className="flex h-full items-center justify-center p-8">
                <ImageUnavailable onRetry={retrySharedImage} />
              </div>
            ) : mediaError ? (
              <MediaLoadFailed target={{ path: filePath, name: fileName, source, driveLink: mediaDriveLink }} error={mediaError} onRetry={retryMedia} />
            ) : errorFallback ? (
              errorFallback(contentError, filePath)
            ) : isNotFound ? (
              <FileNotFoundState filePath={filePath} />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
                <div className="bg-destructive/10 flex h-12 w-12 items-center justify-center rounded-md">
                  <FileWarning className="text-destructive/50 h-6 w-6" />
                </div>
                <p className="text-muted-foreground text-sm font-medium">
                  {tHardcodedUi.raw(
                    'featuresFilesComponentsFileContentRenderer.line692JsxTextFailedToLoadFile',
                  )}
                </p>
                <p className="text-muted-foreground max-w-sm font-mono text-xs break-all">
                  {filePath}
                </p>
                <p className="text-muted-foreground max-w-sm text-xs">{contentError}</p>
              </div>
            ))}

          {/* Image content (non-HEIC) */}
          {!isLoading && !error && imageDataUrl && (
            <CaptionedImage caption={caption} open={captionOpen} onOpenChange={onCaptionOpenChange}>
              <Suspense fallback={<RendererFallback />}>
                <ImageRenderer
                  url={imageDataUrl}
                  className="h-full"
                  fileName={fileName}
                  controls={imageControls}
                  info={imageInfo}
                />
              </Suspense>
            </CaptionedImage>
          )}

          {/* HEIC image — loaded as raw blob, converted to JPEG client-side */}
          {isHeicImage && (blobLoading || heicConverting) && <RendererFallback />}
          {isHeicImage && !blobLoading && !blobError && heicImageUrl && !heicConverting && (
            <CaptionedImage caption={caption} open={captionOpen} onOpenChange={onCaptionOpenChange}>
              <Suspense fallback={<RendererFallback />}>
                <ImageRenderer
                  url={heicImageUrl}
                  className="h-full"
                  fileName={fileName}
                  controls={imageControls}
                  info={imageInfo}
                />
              </Suspense>
            </CaptionedImage>
          )}

          {/* The rich renderers below get `showDownload={false}`: every host of
              this component (the session panel, the file preview modal, the
              public share page) already shows Download in its own toolbar, and
              a second one inside the viewer is the duplicate we removed. */}

          {/* PDF preview */}
          {isContentReady && fileCategory === 'pdf' && fileContent?.content && (
            <Suspense fallback={<RendererFallback />}>
              <PdfRenderer
                fileContent={fileContent.content}
                fileName={fileName}
                className="h-full"
                fitOnOpen={fitOnOpen}
                findText={findText}
                showDownload={false}
                compact={compact}
              />
            </Suspense>
          )}

          {/* DOCX preview */}
          {isContentReady && fileCategory === 'docx' && rawBlob && (
            <Suspense fallback={<RendererFallback />}>
              <DocxRenderer
                blob={rawBlob}
                fileName={fileName}
                className="h-full"
                showDownload={false}
                compact={compact}
              />
            </Suspense>
          )}

          {/* Zip archive — browse the entries, drill into one, extract it */}
          {isContentReady && fileCategory === 'zip' && rawBlob && (
            <Suspense fallback={<RendererFallback />}>
              {/* `key`: the renderer holds per-archive state (which folders
                  are open, which entry is drilled into), and switching files
                  must not carry one archive's expansion onto another's paths.
                  Remounting is React's own reset, and it costs nothing — the
                  blob is already cached by the source. */}
              <ZipRenderer key={filePath} blob={rawBlob} fileName={fileName} className="h-full" />
            </Suspense>
          )}

          {/* XLSX / XLS preview */}
          {(isContentReady || holdDraft) && fileCategory === 'xlsx' && shown.blob && (
            <Suspense fallback={<RendererFallback />}>
              <XlsxRenderer
                key={`xlsx-${filePath}-${shown.revision}-${shown.reload}`}
                blob={shown.blob}
                fileName={fileName}
                className="h-full"
                showDownload={false}
                compact={compact}
                {...(workbookEditable ? { onSave: saveWorkbook, onUnsavedChange: setHasUnsavedChanges } : {})}
              />
            </Suspense>
          )}

          {/* SQLite database viewer */}
          {(holdDraft || (!isLoading && !error && !isNotFound)) && fileCategory === 'sqlite' && (!bytesOnly || shown.blob) && (
            <Suspense fallback={<RendererFallback />}>
              <SqliteRenderer
                key={`sqlite-${filePath}-${shown.revision}-${shown.reload}`}
                filePath={filePath}
                fileName={fileName}
                className="h-full"
                readOnly={readOnly}
                onUnsavedChange={setDatabaseDirty}
                {...(bytesOnly ? { bytes: shown.blob, onSave: saveDatabase } : {})}
              />
            </Suspense>
          )}

          {/* CSV / TSV preview */}
          {!isLoading && !error && csvAsTable && fileContent && (
            <Suspense fallback={<RendererFallback />}>
              <CsvRenderer
                content={fileContent.content}
                fileName={fileName}
                className="h-full"
                showDownload={false}
                compact={compact}
              />
            </Suspense>
          )}

          {/* Video preview */}
          {isContentReady && fileCategory === 'video' && blobUrl && (
            <Suspense fallback={<RendererFallback />}>
              <VideoRenderer url={blobUrl} className="h-full" onError={onMediaError} />
            </Suspense>
          )}

          {/* Audio preview */}
          {isContentReady && fileCategory === 'audio' && blobUrl && (
            <div className="flex h-full flex-col items-center justify-center gap-5 p-8">
              <div className="bg-muted/50 flex h-14 w-14 items-center justify-center rounded-md">
                <svg
                  className="text-muted-foreground h-6 w-6"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                >
                  <path d="M9 18V5l12-2v13" />
                  <circle cx="6" cy="18" r="3" />
                  <circle cx="18" cy="16" r="3" />
                </svg>
              </div>
              <p className="text-muted-foreground text-sm">{fileName}</p>
              <audio controls src={blobUrl} className="w-full max-w-sm" onError={onMediaError} />
            </div>
          )}

          {/* PPTX preview */}
          {isContentReady && fileCategory === 'pptx' && rawBlob && (
            <Suspense fallback={<RendererFallback />}>
              <PptxRenderer
                blob={rawBlob}
                binaryUrl={blobUrl}
                filePath={filePath}
                fileName={fileName}
                className="h-full"
                onDownload={handleDownload}
              />
            </Suspense>
          )}

          {/* HTML preview — served by the sandbox's static file server, so the
              page's own relative assets resolve. `HtmlPreview` owns the wait,
              the retry and the frame; the session panel renders the same one.
              A bytes-only source frames the bytes it read; a Workspace Volume
              page inlines its assets from that volume. */}
          {isHtmlFile && isHtmlPreview && bytesOnly && fileContent?.type === 'text' && (
            <HtmlDocumentFrame
              key={`html-document-${filePath}-${fetchRevision}-${reloadKey}`}
              html={fileContent.content}
              fileName={fileName}
              assets={htmlAssets}
            />
          )}
          {isHtmlFile && isHtmlPreview && !bytesOnly && (
            <HtmlPreview
              key={`html-preview-${filePath}`}
              // A drive mount's page (`/drives/bot/…`) keeps its path: `HtmlPreview` reads it
              // through the drive API. Made absolute under /workspace it 404s on the box.
              path={sessionDriveMountPath(filePath) ?? toSandboxAbsolutePath(filePath)}
              reloadKey={`${fetchRevision}-${reloadKey}`}
              fileName={fileName}
              pendingLabel={tHardcodedUi.raw(
                'featuresFilesComponentsFileContentRenderer.line805JsxTextStartingPreviewServer',
              )}
            />
          )}

          {/* HTML source — shown when preview toggle is off */}
          {isHtmlFile && !isHtmlPreview && !isLoading && !error && fileContent?.type === 'text' && (
            <CodeEditor
              editorClassName={codeEditorEditorClassName}
              key={`html-source-${filePath}-${discardKey}`}
              {...codeEditorProps}
              className={readOnly ? 'min-h-full' : 'h-full'}
            />
          )}

          {/* Binary fallback */}
          {!isLoading &&
            !error &&
            fileContent &&
            fileContent.type === 'binary' &&
            !imageDataUrl &&
            !isHeicImage &&
            !['pdf', 'docx', 'pptx', 'xlsx', 'sqlite', 'video', 'audio'].includes(fileCategory) && (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
                <div className="bg-muted/50 flex h-12 w-12 items-center justify-center rounded-md">
                  <FileWarning className="text-muted-foreground h-6 w-6" />
                </div>
                <p className="text-muted-foreground text-sm">
                  {tHardcodedUi.raw(
                    'featuresFilesComponentsFileContentRenderer.line844JsxTextBinaryFile',
                  )}
                </p>
                <Button variant="outline" onClick={handleDownload}>
                  <DownloadIcon className="mr-1.5 h-3.5 w-3.5" />
                  {tI18nHardcoded.raw('i18nComplete.textd6eafe823591')}
                </Button>
              </div>
            )}

          {/* Text / code content */}
          {!isLoading &&
            !error &&
            fileContent &&
            fileContent.type === 'text' &&
            !imageDataUrl &&
            !csvAsTable &&
            // HTML has its own preview/source branches above.
            !isHtmlFile && (
              <div
                className={cn(
                  'relative flex flex-col',
                  // The diagram fits the pane, so it needs a definite height
                  // even read-only; `min-h-full` would collapse it to zero.
                  readOnly && !(isMermaidFile && isMarkdownPreview) ? 'min-h-full' : 'h-full',
                )}
              >
                {/* Diff indicator */}
                {fileContent.patch && fileContent.patch.hunks.length > 0 && (
                  <BannerAlert variant="warning" className="shrink-0 items-center gap-1.5 rounded-none border-x-0 border-t-0 px-3 py-1.5"><BannerAlertMedia><FileDiff /></BannerAlertMedia><BannerAlertDescription>
                    {tHardcodedUi.raw(
                      'featuresFilesComponentsFileContentRenderer.line869JsxTextUncommittedChanges',
                    )}
                  </BannerAlertDescription></BannerAlert>
                )}
                {isJsonTreeView && isJsonFile ? (
                  <div key={filePath} className="h-full w-full overflow-auto">
                    <JsonTreeView
                      content={hasUnsavedChanges ? latestContentRef.current : displayContent}
                    />
                  </div>
                ) : isMarkdownPreview && isMermaidFile ? (
                  // Reads the unsaved editor text, like the markdown preview
                  // below, so an edit in Source shows up here before saving.
                  <MermaidDiagram
                    key={filePath}
                    source={hasUnsavedChanges ? latestContentRef.current : displayContent}
                    fileName={fileName}
                    onShowSource={() => setIsMarkdownPreview(false)}
                    className="h-full"
                  />
                ) : isMarkdownPreview && isMarkdownFile && docMarkdown ? (
                  <div key={`${filePath}-${discardKey}`} className="h-full w-full overflow-auto">
                    <Suspense fallback={<RendererFallback />}>
                      <MarkdownDoc
                        value={hasUnsavedChanges ? latestContentRef.current : displayContent}
                        documentPath={filePath}
                        onChange={readOnly ? undefined : editMarkdown}
                      />
                    </Suspense>
                  </div>
                ) : isMarkdownPreview && isMarkdownFile ? (
                  // Markdown is prose, so it gets a measure. The markdown root
                  // renders at text-base (16px); full-bleed on a wide viewport that
                  // is ~190 characters per line, well past the comfortable
                  // 65-90. `max-w-2xl` is the same reading column the customize
                  // sections use, and it is a no-op in panels already narrower
                  // than 672px. Deliberately not applied to the code editor:
                  // code line length is the author's decision, and a narrow
                  // column would only add horizontal scrolling.
                  //
                  // The cap sits on an inner element so the scroll container
                  // stays full width and its scrollbar rides the panel edge.
                  <div key={filePath} className="h-full w-full overflow-auto p-6 pb-40">
                    <div className="mx-auto w-full max-w-2xl">
                      <Suspense fallback={null}>
                        <MarkdownWithFrontmatter
                          content={hasUnsavedChanges ? latestContentRef.current : displayContent}
                          documentPath={filePath}
                        />
                      </Suspense>
                    </div>
                  </div>
                ) : (
                  <CodeEditor
                    key={`${filePath}-${discardKey}`}
                    {...codeEditorProps}
                    className={readOnly ? 'min-h-full' : 'h-full'}
                  />
                )}
              </div>
            )}

          {/* File not found fallback — catches cases where loading settled but no content/error */}
          {!showLoadingState && !contentError && isNotFound && (
            <FileNotFoundState filePath={filePath} />
          )}
        </ErrorBoundary>
      </div>
    </div>
  );
}
