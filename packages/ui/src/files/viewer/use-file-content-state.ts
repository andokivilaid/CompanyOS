'use client';

import { useTranslations } from '../../i18n';

import { errorToast, successToast } from '../../primitives/toast';
import { useHeicBlob } from '../../internal/hooks/use-heic-url';
import { isHeicFile } from '../../internal/lib/utils/heic-convert';
import { findDiagnosticsForFile, useDiagnosticsStore } from '../../internal/stores/diagnostics-store';
import { isRuntimeStartingError } from '@kortix/sdk';
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FILE_SAVE_SUGGESTED, type FileContent, type MediaStreamResult, type SharedImageResult, useFileSource } from './file-source';
import { useFileCaption } from '../../internal/stores/file-preview-store';
import { useFileAnnotations } from './file-annotations';
import { getFileCategory, getLanguageFromExt, type FileCategory } from './preview-policy';
import { usePreviewFit } from './preview-fit';
import { useContentRevision } from './use-content-revision';
import type { FileContentRendererProps } from './file-content-renderer';

/** Categories that need a blob fetched via readFileAsBlob */
const BLOB_CATEGORIES = ['docx', 'video', 'audio', 'pptx', 'zip', 'xlsx'] as const;
type BlobCategory = (typeof BLOB_CATEGORIES)[number];

function isImageMime(mimeType?: string): boolean {
  return !!mimeType && mimeType.startsWith('image/');
}

/** The raster images the shared image store holds (R38): not SVG (text), not HEIC (converted). */
const RASTER_IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const NO_SHARED_IMAGE: SharedImageResult = { url: null, loading: false, error: null, retry: () => {} };
const noSharedImage = (): SharedImageResult => NO_SHARED_IMAGE;
const NO_MEDIA_STREAM: MediaStreamResult = { active: false, url: null, onError: () => {} };
const noMediaStream = (): MediaStreamResult => NO_MEDIA_STREAM;

function isBlobCategory(cat: FileCategory): cat is BlobCategory {
  return (BLOB_CATEGORIES as readonly string[]).includes(cat);
}

/** Detect error messages that indicate "file not found" vs other failures. */
function isNotFoundError(errorMsg: string): boolean {
  const lower = errorMsg.toLowerCase();
  return (
    lower.includes('404') ||
    lower.includes('not found') ||
    lower.includes('no such file') ||
    lower.includes('enoent') ||
    lower.includes('does not exist') ||
    lower.includes('path not found')
  );
}

/** A string field of what a source's `save` or `refetch` resolved (`unknown` in its contract). */
function textField(value: unknown, key: 'content' | 'revision'): string | undefined {
  const field: unknown = value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
  return typeof field === 'string' ? field : undefined;
}

/** This long after a save, a read can still answer the text from before it: a cache, or a read that left earlier. */
const STALE_READ_MS = 2000;

/** The latest save: what it wrote, and the texts that were the file before it and the saves right before it. */
interface LastSave {
  written: FileContent;
  replaced: string[];
}

/** The latest save of each file, by path. Its owner outlives the file's own viewer: a stale read can wait in a cache. */
export type LastSaves = ReadonlyMap<string, LastSave>;

export function useFileContentState({
  filePath,
  onSaved,
  readOnly,
  markdownPreview,
  onMarkdownPreviewChange,
  htmlPreview,
  onHtmlPreviewChange,
  onStatusChange,
  targetLine,
  lastSaves: [lastSaves, setLastSaves],
 }: Pick<FileContentRendererProps, 'filePath' | 'onSaved' | 'readOnly' | 'markdownPreview' | 'onMarkdownPreviewChange' | 'htmlPreview' | 'onHtmlPreviewChange' | 'onStatusChange' | 'targetLine'> & { readOnly: boolean; lastSaves: [LastSaves, Dispatch<SetStateAction<LastSaves>>] }) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const fileName = filePath.split('/').pop() || '';
  const isHeicImage = isHeicFile(fileName);

  // `null` outside a <PreviewFitProvider>. Used for one thing only: telling a
  // ratio-fitting surface that an `image` produced nothing to render, in which
  // case no ImageRenderer is ever mounted and no renderer is left to say so
  // itself. Every other failure is reported by the renderer that hit it.
  const previewFit = usePreviewFit();

  // Data access is supplied by the surface (live workspace vs. project git-ref)
  // via <FileSourceProvider>, so this renderer stays presentation-only.
  const source = useFileSource();
  const { useFileContent, useBinaryBlob, Breadcrumbs } = source;

  // Text content (for code/text files, CSV, non-HEIC images).
  // HEIC files are loaded exclusively via the blob pipeline — the text/base64
  // endpoint often returns 500 for HEIC because the server can't encode them.
  // Every BLOB_CATEGORY (zip, video, audio, Office) is fetched ONCE, as bytes.
  // Left on the text path as well it would also be pulled as base64 through
  // /file/content — a second full download, often of the largest file in the
  // workspace, for a string no branch below reads (`isContentReady` resolves
  // off the blob for every BLOB_CATEGORY; KRTX-5752). Keyed off the filename
  // alone, so it cannot depend on the response it is disabling.
  const readsBytesOnly = isBlobCategory(getFileCategory(fileName));
  // A raster image of the live workspace draws from the page's shared image
  // store: the bytes the image card already loaded, at once, else one read of
  // the file as bytes. Never the base64 text read, a second download of the
  // same picture under another cache key (R38).
  const sharedImagePath = source.useSharedImage && RASTER_IMAGE.test(fileName) ? filePath : null;
  // An image the card opened names its bytes' sha256: drawn from the store with no read.
  const sharedImageSha = useFileCaption(filePath, source.captionScope)?.sha256;
  const sharedImage = (source.useSharedImage ?? noSharedImage)(sharedImagePath, sharedImageSha);
  const {
    data: read,
    isLoading,
    error,
    refetch,
    dataUpdatedAt,
  } = useFileContent(isHeicImage || readsBytesOnly || sharedImagePath ? null : filePath);
  // Right after a save, a read of the text it replaced is stale: the file stays what was written, with the
  // revision of that write. Any other text is newer and shows at once.
  const lastSave = lastSaves.get(filePath);
  const readIsStale = !!read && !!lastSave && lastSave.replaced.includes(read.content);
  const fileContent = readIsStale ? lastSave.written : read;
  // A source may return a new `refetch` on every render: the timer below runs from the save, not from a render.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  }, [refetch]);
  useEffect(() => {
    if (!lastSave) return;
    let left = false;
    const timer = setTimeout(async () => {
      // Someone may have put that text back: read once more, and show whatever the file is now.
      if (readIsStale) await refetchRef.current().catch(() => undefined);
      // Leaving the file can end that read without an answer: the next visit reads again.
      if (left) return;
      setLastSaves((current) => {
        if (current.get(filePath) !== lastSave) return current;
        const next = new Map(current);
        next.delete(filePath);
        return next;
      });
    }, STALE_READ_MS);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [filePath, lastSave, readIsStale, setLastSaves]);

  // The agent's turn end refetches this file. The sqlite renderer still
  // reads its own bytes, and the xlsx renderer re-parses the blob its parent
  // passes, so both remount only when the content really changed
  // (structural sharing keeps the reference otherwise). The HTML frame
  // reloads on every refetch: its stylesheets can change while its markup
  // does not. Neither moves on the first load.
  const contentRevision = useContentRevision(fileContent);
  const fetchRevision = useContentRevision(dataUpdatedAt || undefined);

  const [hasUnsavedChanges, setUnsavedState] = useState(false);
  // The same, true from the key on: a read in the render of that key must not pass for the draft's base.
  const hasDraftRef = useRef(false);
  const setHasUnsavedChanges = useCallback((unsaved: boolean) => {
    hasDraftRef.current = unsaved;
    setUnsavedState(unsaved);
  }, []);
  // A refetch may replace server content while CodeEditor retains a dirty draft.
  // CAS must compare against the revision that draft started from.
  const draftRevisionRef = useRef(fileContent?.revision);
  // Tracks the latest editor content so we can save from the header button.
  const latestContentRef = useRef<string>('');
  // Follow the file while there is no draft; header Save must keep the visible dirty draft.
  useEffect(() => {
    if (hasDraftRef.current) return;
    draftRevisionRef.current = fileContent?.revision;
    latestContentRef.current = fileContent?.content ?? '';
  }, [hasUnsavedChanges, fileContent?.revision, fileContent?.content]);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFlash, setSaveFlash] = useState(false);
  // Bumped on discard to force-remount the CodeEditor and reset its internal state.
  const [discardKey, setDiscardKey] = useState(0);

  const language = getLanguageFromExt(fileName);
  const fileCategory = getFileCategory(fileName, fileContent?.mimeType);
  const isMarkdownFile = language === 'markdown';
  // `.mmd` / `.mermaid` share the markdown Preview/Source toggle and its state:
  // both are text files whose rendered form is the default view.
  const isMermaidFile = language === 'mermaid';
  const hasPreviewToggle = isMarkdownFile || isMermaidFile;
  const isJsonFile = language === 'json';
  // A session serves the page from its static file server; a bytes-only source
  // has none, so its page renders from the markup it already read.
  const isHtmlFile = fileCategory === 'html';
  // Markdown defaults to rendered preview (UnifiedMarkdown). Users can flip to
  // source/edit via the eye/code toggle in the header. The state is optionally
  // controlled by the caller (file-preview-modal lifts it into its own chrome).
  const [internalMarkdownPreview, setInternalMarkdownPreview] = useState(true);
  const isMarkdownPreview = markdownPreview ?? internalMarkdownPreview;
  const setIsMarkdownPreview = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(isMarkdownPreview) : next;
      if (onMarkdownPreviewChange) onMarkdownPreviewChange(resolved);
      if (markdownPreview === undefined) setInternalMarkdownPreview(resolved);
    },
    [isMarkdownPreview, markdownPreview, onMarkdownPreviewChange],
  );
  const [isJsonTreeView, setIsJsonTreeView] = useState(false);
  // HTML files default to rendered preview mode. A jump to a line (a
  // content-search match) defaults to the source: the rendered page has no
  // lines to scroll to. `null` is the default; the header toggle sets a choice.
  const [htmlPreviewChoice, setHtmlPreviewChoice] = useState<boolean | null>(null);
  const isHtmlPreview = htmlPreview ?? htmlPreviewChoice ?? !targetLine;
  const setIsHtmlPreview = (next: boolean) => {
    onHtmlPreviewChange?.(next);
    if (htmlPreview === undefined) setHtmlPreviewChoice(next);
  };

  const saveFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear the transient "saved" flash timer if we unmount before it fires.
  useEffect(
    () => () => {
      if (saveFlashTimerRef.current) clearTimeout(saveFlashTimerRef.current);
    },
    [],
  );

  // LSP diagnostics for this file from the global diagnostics store
  // Uses suffix-matching because LSP stores absolute paths but we use relative paths
  const diagByFile = useDiagnosticsStore((s) => s.byFile);
  // Plus what the surface knows about this file (`FileAnnotationsProvider`):
  // the repository view's kortix.yaml issues.
  const annotations = useFileAnnotations(filePath);
  const fileDiagnostics = useMemo(() => {
    const lsp = findDiagnosticsForFile(diagByFile, filePath);
    return annotations.length > 0 ? [...(lsp ?? []), ...annotations] : lsp;
  }, [diagByFile, filePath, annotations]);
  const fileDiagErrorCount = useMemo(
    () => fileDiagnostics?.filter((d) => d.severity === 1).length ?? 0,
    [fileDiagnostics],
  );
  const fileDiagWarningCount = useMemo(
    () => fileDiagnostics?.filter((d) => d.severity === 2).length ?? 0,
    [fileDiagnostics],
  );

  // Binary blob for DOCX, video, audio, PPTX, XLSX — AND HEIC images.
  // PDFs intentionally use /file/content base64 so PdfRenderer can create a Blob URL from the string.
  // A bytes-only source (the project's Files) also serves the SQLite bytes:
  // that renderer would otherwise read a sandbox path, and there is no
  // sandbox behind Files.
  const readsOwnBytes = fileCategory === 'sqlite';
  // A video or audio file of the live sandbox plays as a stream: its first
  // frame needs the first bytes, not the whole file (KRTX-5752). The Blob read
  // takes over when the stream fails.
  const mediaStream = (source.useMediaStream ?? noMediaStream)(
    fileCategory === 'video' || fileCategory === 'audio' ? filePath : null,
  );
  const blobPath =
    !mediaStream.active && (isBlobCategory(fileCategory) || isHeicImage || (source.bytesOnly && readsOwnBytes))
      ? filePath
      : null;
  const binary = useBinaryBlob(blobPath);
  const rawBlob = binary.blob;
  const blobUrl = mediaStream.active ? mediaStream.url : binary.blobUrl;
  const mediaError = (mediaStream.active && mediaStream.error) || null;
  const binaryLoading = mediaStream.active ? !mediaStream.url && !mediaError : binary.isLoading;
  const blobLoading = sharedImagePath ? sharedImage.loading : binaryLoading;
  const blobError = sharedImagePath ? sharedImage.error : mediaError ?? binary.error;
  const hasBytes = sharedImagePath ? !!sharedImage.url : mediaStream.active ? !!mediaStream.url : !!rawBlob;

  // HEIC conversion — converts the raw HEIC blob to a renderable JPEG URL
  const { url: heicImageUrl, isConverting: heicConverting } = useHeicBlob(
    isHeicImage ? rawBlob : null,
    fileName,
  );

  const displayContent = fileContent?.content ?? '';

  // Download handler
  const handleDownload = useCallback(async () => {
    if (!fileName) return;
    try {
      await source.download(filePath, fileName);
    } catch {
      errorToast(tHardcodedUi('i18nComplete.textc85c359673e0', { value0: fileName }));
    }
  }, [fileName, source, filePath, tHardcodedUi]);

  // Save handler — called by CodeEditor (Cmd+S) and by the header Save button.
  // When called from the header button we pass latestContentRef.current.
  // When called from CodeEditor's Cmd+S, CodeEditor passes its own localContent.
  const draftGeneration = useRef(0);
  const handleSave = useCallback(
    async (content: string) => {
      if (readOnly) return;
      const generation = draftGeneration.current;
      const replaced = [...(lastSave?.replaced ?? []), fileContent?.content ?? ''];
      const sentRevision = draftRevisionRef.current;
      let writtenRevision: string | undefined;
      setIsSaving(true);
      try {
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const file = new File([blob], fileName, { type: 'text/plain' });
        if (source.save) {
          const outcome = await source.save(filePath, file, sentRevision);
          if (outcome === FILE_SAVE_SUGGESTED) {
            // Nothing was saved and the source said where the change went: back to the file's own content.
            if (draftGeneration.current !== generation) return;
            latestContentRef.current = fileContent?.content ?? '';
            setHasUnsavedChanges(false);
            setDiscardKey((k) => k + 1);
            return;
          }
          writtenRevision = textField(outcome, 'revision');
        } else {
          const parentPath = filePath.substring(0, filePath.lastIndexOf('/'));
          await source.upload(file, parentPath || undefined);
        }
        // A draft typed during the save starts from the text just written, never from a later writer's. When a
        // read moved the revision before this answer came, the editor already shows that read.
        if (writtenRevision && draftRevisionRef.current === sentRevision) draftRevisionRef.current = writtenRevision;
        const written: FileContent = { ...fileContent, type: 'text', content, ...(writtenRevision ? { revision: writtenRevision } : {}) };
        setLastSaves((current) => new Map(current).set(filePath, { written, replaced }));
        // Refetch so fileContent.content (= originalContent for CodeEditor) updates.
        // CodeEditor's originalContent effect will then sync savedContent.current
        // to match localContent, clearing its internal hasChanges flag.
        const refreshed = await refetch();
        const readBack = refreshed && typeof refreshed === 'object' && 'data' in refreshed ? refreshed.data : undefined;
        const readText = textField(readBack, 'content');
        // The store named no revision: the read-back does, when it is the text just written.
        if (!writtenRevision && readText === content) draftRevisionRef.current = textField(readBack, 'revision');
        if (draftGeneration.current !== generation) return;
        // Another writer saved right after this one: open the editor on their text.
        if (readText !== undefined && readText !== content && !replaced.includes(readText)) setDiscardKey((k) => k + 1);
        setHasUnsavedChanges(false);
        setSaveFlash(true);
        if (saveFlashTimerRef.current) clearTimeout(saveFlashTimerRef.current);
        saveFlashTimerRef.current = setTimeout(() => setSaveFlash(false), 2000);
        onSaved?.();
        successToast(tI18nHardcoded.raw('i18nComplete.text8d63209935bf'));
      } catch (err) {
        errorToast(
          tHardcodedUi('i18nComplete.texta35cc9aee543', {
            value0:
              err instanceof Error
                ? err.message
                : tI18nHardcoded.raw('i18nComplete.text27c2ccd962c2'),
          }),
        );
        throw err;
      } finally {
        setIsSaving(false);
      }
    },
    [filePath, fileName, refetch, onSaved, readOnly, source, tHardcodedUi, tI18nHardcoded, fileContent, lastSave, setLastSaves],
  );

  // Discard handler — force-remounts CodeEditor so it re-initialises from fileContent.content.
  const handleDiscard = useCallback(() => {
    if (readOnly) return;
    latestContentRef.current = fileContent?.content ?? '';
    setHasUnsavedChanges(false);
    setDiscardKey((k) => k + 1);
  }, [readOnly, fileContent?.content]);

  // Track editor content changes (called on every keystroke by CodeEditor)
  const handleEditorChange = useCallback(
    (content: string) => {
      if (readOnly) return;
      draftGeneration.current++;
      hasDraftRef.current = content !== (fileContent?.content ?? '');
      latestContentRef.current = content;
    },
    [readOnly, fileContent?.content],
  );

  // Cmd+S handler for when CodeEditor is not mounted (e.g. markdown preview). Text only: a workbook's unsaved
  // edits are the grid's, which saves its own bytes.
  const isText = fileContent?.type === 'text';
  const editorMounted = isHtmlFile
    ? !isHtmlPreview
    : !(isJsonFile && isJsonTreeView) && !(hasPreviewToggle && isMarkdownPreview);
  useEffect(() => {
    if (readOnly || editorMounted || !isText) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (hasUnsavedChanges && latestContentRef.current) {
          void handleSave(latestContentRef.current).catch(() => undefined);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [readOnly, editorMounted, isText, hasUnsavedChanges, handleSave]);

  // Warn before leaving the page with unsaved changes
  useEffect(() => {
    if (readOnly || !hasUnsavedChanges) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [readOnly, hasUnsavedChanges]);

  // Image rendering — skip HEIC (handled separately via blob pipeline)
  const imageDataUrl = useMemo(() => {
    if (isHeicImage) return null;
    if (sharedImagePath) return sharedImage.url;
    if (fileContent?.encoding === 'base64' && isImageMime(fileContent.mimeType)) {
      return `data:${fileContent.mimeType};base64,${fileContent.content}`;
    }
    return null;
  }, [fileContent, isHeicImage, sharedImagePath, sharedImage.url]);

  // Determine loading state
  const needsBlob = isBlobCategory(fileCategory) || isHeicImage || (!!source.bytesOnly && readsOwnBytes) || !!sharedImagePath;
  const isContentReady = needsBlob ? !blobLoading && !blobError : !isLoading && !error;
  const contentError = needsBlob
    ? blobError
    : error instanceof Error
      ? error.message
      : error
        ? String(error)
        : null;
  const showLoadingState = needsBlob ? blobLoading : isLoading;

  // A readiness 503 means the sandbox is parked or still booting — a pending
  // state, never a failure. The file hooks keep polling while this is true
  // (SANDBOX_WAKING_REFETCH_INTERVAL_MS), so the content appears on its own
  // once the box is up.
  const isSandboxWaking = !!contentError && isRuntimeStartingError(contentError);

  // Detect "file not found" — either via explicit error or empty resolution
  const isNotFound = useMemo(() => {
    if (contentError) return isNotFoundError(contentError);
    // Query settled with no data and no error → file likely doesn't exist
    if (!showLoadingState && !contentError && !needsBlob && !isLoading && !fileContent) return true;
    if (!showLoadingState && !contentError && needsBlob && !blobLoading && !blobError && !hasBytes)
      return true;
    return false;
  }, [
    contentError,
    showLoadingState,
    needsBlob,
    isLoading,
    fileContent,
    blobLoading,
    blobError,
    hasBytes,
  ]);

  // Report load status up (used by `show` cards to hide dead references). Only
  // fires when a caller opts in via `onStatusChange`; the default viewer is
  // unaffected.
  useEffect(() => {
    if (!onStatusChange) return;
    if (isNotFound) onStatusChange('error');
    else if (showLoadingState || isSandboxWaking) onStatusChange('loading');
    else onStatusChange('ready');
  }, [onStatusChange, isNotFound, showLoadingState, isSandboxWaking]);

  // An `image` that settled without an image to show: bytes whose mime is not
  // `image/*` (so `imageDataUrl` stayed null and the binary/text fallback ran
  // instead), or a HEIC whose blob never arrived. No ImageRenderer is mounted
  // on those paths, so nothing downstream can report the failure — this is the
  // case the surface itself has to speak for.
  //
  // A HEIC whose CONVERSION fails is deliberately not one of them:
  // `use-heic-url.ts` catches the HEIC decoder rejection and falls back to a blob
  // URL over the raw bytes, which a browser with native HEIC support then
  // renders correctly. So `heicImageUrl` is set, this predicate is false, and
  // ImageRenderer mounts. Where the browser also cannot decode it, the release
  // comes from ImageRenderer exhausting its own retries ~5s later — a known,
  // accepted window during which a ratio-fitting consumer still holds the
  // previous document's width. Widening this predicate to pre-empt it would
  // break the browsers the fallback exists for.
  //
  // A HEIC whose blob just resolved is ALSO not one of them, for one render:
  // `useHeicBlob` flips `isConverting` to true inside its effect
  // (`use-heic-url.ts:29`), which runs after this render commits. On the
  // render where `blobLoading` first goes false, `heicConverting` is still
  // `false` and `heicImageUrl` is still `null` even though conversion is
  // about to start — not because it failed. Only a HEIC whose blob never
  // arrived (`rawBlob` still null/absent) counts as producing nothing.
  const heicAboutToConvert = isHeicImage && !!rawBlob;
  const imageProducedNothing =
    fileCategory === 'image' &&
    !showLoadingState &&
    !heicConverting &&
    !imageDataUrl &&
    !heicImageUrl &&
    !heicAboutToConvert;

  useEffect(() => {
    if (!previewFit || !imageProducedNothing) return;
    previewFit.reportUnmeasurable();
  }, [previewFit, imageProducedNothing]);

  return {
    source, Breadcrumbs, fileContent, isLoading, error, suggests: !!source.suggests,
    contentRevision, fetchRevision, hasUnsavedChanges, setHasUnsavedChanges, isSaving,
    saveFlash, latestContentRef, discardKey, fileName, isHeicImage,
    language, fileCategory, isMarkdownFile, isMermaidFile, hasPreviewToggle,
    isJsonFile, isHtmlFile, isMarkdownPreview, setIsMarkdownPreview, isJsonTreeView,
    setIsJsonTreeView, isHtmlPreview, setIsHtmlPreview, fileDiagErrorCount, fileDiagWarningCount,
    fileDiagnostics, tHardcodedUi, tI18nHardcoded, blobUrl, rawBlob,
    blobLoading, blobError, sharedImagePath, retrySharedImage: sharedImage.retry, heicImageUrl, heicConverting, displayContent,
    handleDownload, handleSave, handleDiscard, handleEditorChange, imageDataUrl,
    needsBlob, isContentReady, contentError, showLoadingState, isSandboxWaking,
    isNotFound, onMediaError: mediaStream.active ? mediaStream.onError : undefined,
    mediaError, retryMedia: mediaStream.retry, mediaDriveLink: mediaStream.driveLink,
  };
}
