'use client';

import { imagePathProps } from '../../../lib/image-path';
import { useTranslations } from '../../../i18n';
/**
 * `FilePreview` — one file, fetched and shown.
 *
 * Clicking an output used to mount the entire file *manager* — a tree, a search
 * box, a breadcrumb bar, git chips — to show a single file the user had already
 * named. That is a filing cabinet in answer to "show me the page". This reads
 * the one path from the sandbox and renders it, and nothing else.
 *
 * Text goes to `FileViewer`, which owns the toolbar. The states that have no
 * text — loading, failed, images, binaries — still need a name and a way out,
 * so they get the same bar from `PreviewShell`. Both bars build their actions
 * with `ViewerActions`, which is the only reason the two cannot drift.
 */

import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import {
  FileContentRenderer,
  type FileSource,
  FileSourceProvider,
  PreviewFitProvider,
  isUsableIntrinsicSize,
} from '../../../files/viewer';
import { isRich, reportsIntrinsicSize } from '../../../files/viewer/file-shape';
import { getFileCategory } from '../../../files/viewer/preview-policy';
import { useContentRevision } from '../../../files/viewer/use-content-revision';
import { useHeldFileSource } from '../../../files/viewer/file-source';
import { volumeFileSource, workspaceFileSource } from '../../../files/runtime/file-source';
import { useServerHealth } from '../../../files/runtime/hooks/use-server-health';
import { NO_OWNER, sessionFilesKey, useSessionFileSource } from '../../../files/runtime/session-file-source';
import { sessionDriveMountPath } from '../../../internal/files/session-drive-files';
import { useWorkspaceVolumeSource, volumeBlobVersion } from '../../../internal/files/session-workspace-volume';
import { type FileOwner, PostedFileOwnerContext } from '../../../internal/stores/file-preview-store';
import { useFileContent } from '../../../files/runtime/hooks';
import { useFileRefresh } from '../../../files/runtime/hooks/use-file-refresh';
import { getFileIcon } from '../../../files/project/components/file-icon';
import { useIsMobile } from '../../../internal/hooks';
import { track } from '../../../lib/telemetry';
import { useKortixComputerStore, useToggleExpanded } from '../../../internal/stores/kortix-computer-store';
import { ApiError, isSandboxNotReadyError } from '@kortix/sdk';
import { saveFile } from '../../../internal/files/runtime-files';
import {
  binaryBlobKeys,
  fileContentKeys,
  useRuntimeConnectionStore,
} from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { FileXIcon as FileWarning, PresentationIcon as Presentation } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { CloseButton, DetailSidebarToggle } from './detail-view';
import { FileViewer } from '../../../files/viewer/file-viewer';
import {
  PanelWidthButton,
  RefreshButton,
  type ShareContext,
  ViewerActions,
  type ViewerCopy,
  ViewerDownloadAction,
  ViewerPathPill,
  fileShareInput,
} from '../../../files/viewer/viewer-actions';
import type { FileTarget } from '../../../files/actions/file-operations';
import { useDriveLink } from '../../../files/actions/use-drive-link';
import { sessionFileLink } from '../../../files/actions/file-paths';
import { useOpenFile } from '../../../files/actions/open-file';
import { useSessionIds } from '../../../providers/session-ids';
import { SESSION_BAR_CLASS } from '../../../internal/layout/panel-chrome';
import { cn } from '../../../lib/utils';
import { useOverPage } from '../../../files/viewer/over-page';
import { useFilesScope } from '../../../files/runtime/hooks/use-files-scope';

// zustand v5's own hook feeds React's `useSyncExternalStore` a
// `getServerSnapshot` pinned to `getInitialState()` — correct for real SSR
// (sandbox health can only ever be learned from a client-side poll, so it is
// genuinely "connecting" at request time), but it means a real server-render
// dispatcher can never observe a `setState` call that happened earlier in the
// same process, as this component's render tests need to. Reading through
// `getState()` for both snapshots sidesteps that — same live value, same
// reactivity via `subscribe`, no behavior change in the browser or real SSR.
/** The toolbar's Refresh control, as both toolbars take it. */
type ViewerRefresh = { onRefresh: () => void; refreshing: boolean };

const noPanel = () => {};

const getSandboxAliveSnapshot = () => {
  const s = useRuntimeConnectionStore.getState();
  return s.status === 'connected' && s.healthy === true;
};

/**
 * The toolbar for every state that isn't text. Same shape and same actions as
 * `FileViewer`'s — the difference is only which copy actions the pill holds:
 * most of these states have no content a clipboard could hold, so only
 * `Copy link` shows (see `ViewerActions`). The binary-image branch is
 * the exception and hands one in via `copy`. Without this shell, a file that
 * fails to load would strand the user in a pane with no title and no exit.
 */
function PreviewShell({
  name,
  fileName = name,
  path,
  shareContext,
  onClose,
  onPresent,
  copy,
  refresh,
  target,
  children,
}: {
  /** The display name shown in the toolbar text — a human title when one
   *  exists (W3). */
  name: string;
  /** The real, on-disk filename — drives the icon glyph and the bytes
   *  Download actually saves. Defaults to `name` for callers with no
   *  separate display title. */
  fileName?: string;
  path: string;
  /** Project-session ids the share link is scoped to. Omitted where the session
   *  has no project context yet, in which case the control is omitted entirely
   *  rather than shown disabled (W4). */
  shareContext?: ShareContext;
  onClose: () => void;
  /** Opens this deck full-screen in the fullscreen presentation viewer (W14).
   *  Present, not download-then-view: the deck already renders live off the
   *  sandbox. Omitted entirely (not disabled) for anything that isn't a
   *  presentation_gen deck. */
  onPresent?: () => void;
  /** The clipboard action for the one preview state that has one — the
   *  binary-image branch, copying the picture itself. Omitted everywhere else,
   *  which leaves `Copy link` as the pill's only copy action. */
  copy?: ViewerCopy;
  /** Re-reads the file on demand. See `RefreshButton`. */
  refresh: ViewerRefresh;
  /** The file as its menu and Download act on it. */
  target: FileTarget;
  children: React.ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const isMobile = useIsMobile();

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div data-viewer-bar="" className={cn(SESSION_BAR_CLASS, 'gap-1 px-2.5')}>
        <DetailSidebarToggle className="ml-1" />
        <ViewerPathPill
          icon={getFileIcon(fileName, { className: 'size-4', variant: 'monochrome' })}
          path={path}
          fileName={name}
          target={target}
        >
          <RefreshButton onRefresh={refresh.onRefresh} refreshing={refresh.refreshing} />
          <ViewerActions
            copy={copy}
            shareContext={shareContext}
            shareInput={fileShareInput(path, fileName)}
          />
        </ViewerPathPill>
        {/* The `icon` members grow to the 29px path pill beside them (styles/components.css). */}
        <ButtonGroup className="shrink-0">
          {/* Present is not a way of taking the deck with you — it changes what
              you are looking at — so it stays its own control outside the pill. */}
          {onPresent && (
            <Hint label={tI18nComplete.raw('text43f9b89c0b9d')} side="bottom">
              <Button
                variant="secondary"
                size="icon"
                aria-label={tI18nComplete.raw('text43f9b89c0b9d')}
                onClick={onPresent}
                className="active:scale-[0.96]"
              >
                <Presentation className="size-3.5" />
              </Button>
            </Hint>
          )}
          <ViewerDownloadAction download={{ path, fileName, run: target.source.download, read: target.source.read, sourceId: target.source.id }} />
          <PanelWidthButton isMobile={isMobile} />
          <CloseButton onClose={onClose} />
        </ButtonGroup>
      </div>
      <div data-reopen-scroll={`file:${path}`} className="min-h-0 min-w-0 flex-1 overflow-auto">{children}</div>
    </div>
  );
}

/**
 * Put the picture itself on the clipboard — a sibling to Download, not a
 * replacement: Download saves the file, this pastes the pixels straight into a
 * doc or chat.
 *
 * Browsers only accept `image/png` in a `ClipboardItem` reliably, so anything
 * else is redrawn through a canvas first. Throwing is the signal for "did not
 * copy": `ViewerActions` catches it and simply withholds the confirmation,
 * which is how the rest of this panel treats a denied clipboard permission.
 */
async function copyImageToClipboard(mimeType: string, base64: string): Promise<void> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  let blob: Blob = new Blob([bytes], { type: mimeType });
  if (mimeType !== 'image/png') {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
    );
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  track('image_copied');
}

/**
 * `ClipboardItem` is missing on older browsers (and during SSR). Feature-detect
 * rather than offer a `Copy` that can only fail — without it the pill keeps
 * only `Copy link`, which every browser can do (W4).
 */
function canCopyImages(): boolean {
  return typeof ClipboardItem !== 'undefined';
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-muted-foreground flex h-full min-h-40 flex-col items-center justify-center gap-2 p-6 text-center text-sm">
      {children}
    </div>
  );
}

export { isRich, isSvg, reportsIntrinsicSize } from '../../../files/viewer/file-shape';

export function FilePreview({
  path,
  name,
  fileName = name,
  shareContext,
  owner,
  onClose,
  onPresent,
}: {
  path: string;
  /** The session whose computer holds the file, when it is not the open one (an Agent chat): read-only. Fixed per mount. */
  owner?: FileOwner;
  /** Forwarded to the toolbar's share control. See `PreviewShell`. */
  shareContext?: ShareContext;
  /** The display name shown in the toolbar — a human title when the output
   *  carries one (W3), the real filename otherwise. */
  name: string;
  /** The real, on-disk filename. Drives file-category detection, the icon
   *  glyph, what Download actually saves, and `FileViewer`'s language/markdown
   *  detection — all of which need the real extension, not a human title that
   *  may carry none. Defaults to `name` for callers with no separate title. */
  fileName?: string;
  /** The detail layer's header is suppressed for files — the viewer's toolbar
   *  owns the name and the close, so there is one bar instead of two. */
  onClose: () => void;
  /** Opens this deck full-screen in the presentation viewer (W14). Omitted
   *  entirely (not disabled) for anything that isn't a presentation_gen deck. */
  onPresent?: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const ids = useSessionIds();
  const ownerSource = useSessionFileSource(owner ?? NO_OWNER, 'wake');
  // Another session's file: its source reads every kind, through the shared renderer.
  const rich = !!owner || isRich(fileName);

  const holder = owner ?? (ids.projectId && ids.sessionId ? { projectId: ids.projectId, sessionId: ids.sessionId } : null);
  const driveLink = useDriveLink(path, owner);
  const target: FileTarget = {
    path,
    name: fileName,
    source: owner ? ownerSource : workspaceFileSource,
    link: holder ? sessionFileLink(holder, path) : driveLink,
    driveLink,
  };
  // The desktop app's File menu acts on the file this shows.
  const overPage = useOverPage();
  const toggleExpanded = useToggleExpanded();
  useOpenFile(target, overPage ? overPage.toPanel : toggleExpanded);

  // Opening at fit-to-page is PDF-only. It is the one renderer here whose zoom
  // is a real mode rather than a scaled stage, so it can meet the fitted column
  // at exactly one page wide; every other category ignores the prop. Derived
  // from the category, not the extension, so `.PDF` and `.pdf` agree.
  const isPdf = getFileCategory(fileName) === 'pdf';

  // An .xlsx edits in place in the workbook grid the Spreadsheet Artifact uses, and Save writes its
  // bytes over the file in the session's computer; a Markdown file reads as a doc.
  // Save writes over the file itself: the daemon's upload never overwrites (it writes a suffixed copy), so the
  // workbook goes through the atomic overwrite (the Workspace Volume while the computer does not run). Save resolves
  // once this file's text and bytes are read again, so the viewer shows what was saved, never an older cached version.
  const queryClient = useQueryClient();
  const serverUrl = useFilesScope();
  const volumeSource = useWorkspaceVolumeSource(useServerHealth().parked, owner ? null : path);
  // Keep the existing write adapter: only the offline volume saves in place.
  const fromVolume = volumeSource === 'volume';
  const workbookFileSource = useMemo<FileSource>(
    () => ({
      ...workspaceFileSource,
      // The grid's draft keeps the version of the bytes it opened: through the volume (the computer stopped since)
      // the save is conditional, so a newer file is refused, never overwritten.
      versionOf: volumeBlobVersion,
      save: async (filePath, file, revision) => {
        const saved = await saveFile(filePath, file, revision, { overwriteOnBox: true });
        // A read-back that fails rejects the save: the grid keeps its edits for the next Save.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: fileContentKeys.file(serverUrl, filePath) }, { throwOnError: true }),
          queryClient.invalidateQueries({ queryKey: binaryBlobKeys.file(serverUrl, filePath) }, { throwOnError: true }),
        ]);
        return saved;
      },
    }),
    [queryClient, serverUrl],
  );
  // While the viewer holds unsaved edits, the source they were opened from stays (a computer that starts or stops
  // meanwhile would reload the bytes and change where Save writes).
  const { source: richSource, onUnsavedChange } = useHeldFileSource(
    owner ? ownerSource : fromVolume ? volumeFileSource : workbookFileSource,
  );

  // The panel's width for this document. A renderer reports the intrinsic size
  // it decoded; `session-layout` turns the ratio into a split (see
  // `resolveSideSize`). Only the branches that actually SHOW a document report:
  // the loading, error, and text branches keep today's width, because a spinner
  // and a paragraph have no shape of their own to honor.
  // Over the page there is no panel to size.
  const setStoredAspect = useKortixComputerStore((s) => s.setPanelAspect);
  const setPanelAspect = overPage ? noPanel : setStoredAspect;

  const sandboxAlive = useSyncExternalStore(
    useRuntimeConnectionStore.subscribe,
    getSandboxAliveSnapshot,
    getSandboxAliveSnapshot,
  );

  // The rich renderers fetch their own bytes (and stream the big ones), so
  // pulling the whole file into a string here first would be wasted work.
  const { data, isLoading, isError, error, dataUpdatedAt } = useFileContent(path, {
    enabled: !rich,
  });

  // The agent's turn end refetches this file (the SDK invalidates the workspace
  // file caches), so text updates in place. Refresh is the manual safety net.
  // An HTML page reloads on every refetch, not only on changed markup: the
  // stylesheets and scripts it points at are separate files.
  const { refresh: onRefresh, refreshing, reloadKey } = useFileRefresh(path);
  const refresh: ViewerRefresh = {
    onRefresh: owner ? () => void queryClient.invalidateQueries({ queryKey: sessionFilesKey(owner) }) : onRefresh,
    refreshing,
  };
  const fetchRevision = useContentRevision(dataUpdatedAt || undefined);

  const inDrive = !!sessionDriveMountPath(path);
  // A readiness 503 means the sandbox is parked or booting — a pending state,
  // never a failure. `useFileContent` keeps polling while this is true, so the
  // content replaces the waking notice on its own.
  const sandboxWaking = volumeSource === 'other' && isError && isSandboxNotReadyError(error);

  // A file that cannot be opened has no shape, and `openDetail` no longer
  // clears the ratio on the way in for anything that CAN measure (see
  // `reportsIntrinsicSize`) — so a dead or renamed PDF would otherwise show
  // "This file couldn't be opened" at the previous document's width. Both
  // failure paths clear it: this one for the non-rich branch below, and
  // `onStatusChange` for the rich branch, where a not-found is handled inside
  // `FileContentRenderer` and never reaches this component's own error state.
  const failedToOpen = !rich && !isLoading && (isError || !data);
  useEffect(() => {
    if (failedToOpen) setPanelAspect(null);
  }, [failedToOpen, setPanelAspect]);

  // Stable identity: `FileContentRenderer` keeps this in an effect's
  // dependency array, and an inline arrow would re-run it on every render.
  const handleStatusChange = useCallback(
    (status: 'loading' | 'ready' | 'error') => {
      if (status === 'error') setPanelAspect(null);
    },
    [setPanelAspect],
  );

  if (rich) {
    return (
      <PreviewShell
        name={name}
        target={target}
        shareContext={shareContext}
        fileName={fileName}
        path={path}
        onClose={onClose}
        onPresent={onPresent}
        refresh={refresh}
      >
        <FileSourceProvider value={richSource}>
          {/* Inside the source provider, not around it: a renderer that
              measures also fetches, and nesting this way means it never has to
              choose which context it is allowed to have. */}
          {/* `onUnmeasurable` is the other half of holding a ratio across a
              nav (see `Detail.measures`): a file that fetches fine and cannot
              be RENDERED — a corrupt PDF, bytes that are not the image they
              claim — reports 'ready' and no size, so without this the panel
              would sit at the previous document's width behind a broken
              preview. Only the renderer can tell those apart from "still
              decoding". */}
          <PreviewFitProvider
            onMeasure={({ width, height }) => setPanelAspect(width / height)}
            onUnmeasurable={() => setPanelAspect(null)}
          >
            {/* A workspace file this one links to opens from the same computer. */}
            <PostedFileOwnerContext.Provider value={owner}>
              <FileContentRenderer
                filePath={path}
                reloadKey={reloadKey}
                showCaption
                showHeader={false}
                className="h-full"
                fitOnOpen={isPdf}
                onStatusChange={handleStatusChange}
                onUnsavedChange={onUnsavedChange}
                readOnly={!!owner}
                editWorkbook={!owner}
                docMarkdown
              />
            </PostedFileOwnerContext.Provider>
          </PreviewFitProvider>
        </FileSourceProvider>
      </PreviewShell>
    );
  }

  if (isLoading) {
    return (
      <PreviewShell
        name={name}
        target={target}
        shareContext={shareContext}
        fileName={fileName}
        path={path}
        onClose={onClose}
        onPresent={onPresent}
        refresh={refresh}
      >
        <Centered>
          <Loading />
        </Centered>
      </PreviewShell>
    );
  }

  if (isError || !data) {
    return (
      <PreviewShell
        name={name}
        target={target}
        shareContext={shareContext}
        fileName={fileName}
        path={path}
        onClose={onClose}
        onPresent={onPresent}
        refresh={refresh}
      >
        <Centered>
          {sandboxWaking ? (
            <>
              <Loading className="size-5" />
              <span>{tI18nComplete.raw('textf7db0cb35bc2')}</span>
            </>
          ) : (
            <>
              <FileWarning className="size-5" />
              <span>
                {!sandboxAlive && volumeSource === 'other' && !inDrive
                  ? tI18nComplete.raw('text2a0be92cc91f')
                  : tI18nComplete.raw('textd59d8e8ed646')}
              </span>
              {inDrive && error instanceof ApiError && !!error.status && <span className="max-w-sm text-xs">{error.message}</span>}
            </>
          )}
        </Centered>
      </PreviewShell>
    );
  }

  // Binary payloads arrive base64-encoded. An image is the one kind we can
  // meaningfully show; anything else is bytes, and saying so beats rendering
  // mojibake.
  if (data.type === 'binary') {
    const isImage = data.mimeType?.startsWith('image/') && data.encoding === 'base64';
    return (
      <PreviewShell
        name={name}
        target={target}
        shareContext={shareContext}
        fileName={fileName}
        path={path}
        onClose={onClose}
        onPresent={onPresent}
        refresh={refresh}
        copy={
          isImage && canCopyImages()
            ? {
                run: () => copyImageToClipboard(data.mimeType!, data.content),
                ariaLabel: tI18nComplete.raw('text3cb27ae0fbca'),
              }
            : undefined
        }
      >
        {isImage ? (
          <div className="flex items-start justify-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={`data:${data.mimeType};base64,${data.content}`}
              alt={name}
              {...imagePathProps(path)}
              className="max-w-full rounded-lg"
              onLoad={(e) => {
                // The same measurement the rich renderers publish through
                // <PreviewFitProvider>, minus the context — here the <img> IS
                // the renderer, so there is nothing to provide it to. Guarded
                // by the very predicate that context uses, so the two paths
                // cannot disagree about what a usable size is.
                const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                if (isUsableIntrinsicSize({ width, height })) setPanelAspect(width / height);
              }}
            />
          </div>
        ) : (
          <Centered>
            <FileWarning className="size-5" />
            <span>{tI18nComplete.raw('text3bfc0ea39768')}</span>
          </Centered>
        )}
      </PreviewShell>
    );
  }

  return (
    <FileViewer
      content={data.content}
      fileName={fileName}
      path={path}
      shareContext={shareContext}
      onClose={onClose}
      refresh={refresh}
      reloadKey={`${fetchRevision}-${reloadKey}`}
      bytesOnly={volumeSource !== 'other'}
      docMarkdown
      target={target}
    />
  );
}
