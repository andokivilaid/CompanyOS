'use client';

import type { RequestAccessInput } from '@kortix/sdk';
import type { SessionWorkspaceVolume } from '../../internal/files/session-workspace-volume';
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';

/**
 * Minimal file-content shape the renderer needs. Mirrors each feature's
 * `FileContent` type (structurally identical) so feature adapters can supply
 * their own typed hooks without conversion.
 */
export interface FileContent {
  revision?: string;
  type: 'text' | 'binary';
  content: string;
  patch?: FilePatch;
  /** present when content is base64-encoded (images, binaries) */
  encoding?: 'base64';
  mimeType?: string;
}

export interface FilePatch {
  oldFileName: string;
  newFileName: string;
  oldHeader?: string;
  newHeader?: string;
  hunks: FilePatchHunk[];
  index?: string;
}

export interface FilePatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface FileContentResult {
  data: FileContent | undefined;
  isLoading: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
  /** When the current data arrived. Moves on every successful refetch, even
   *  one that returned the same bytes — the HTML preview reloads on it,
   *  because a page's stylesheets can change while its markup does not. */
  dataUpdatedAt?: number;
}

export interface BinaryBlobResult {
  blobUrl: string | null;
  blob: Blob | null;
  isLoading: boolean;
  error: string | null;
}

/**
 * A read the caller may not make because they see the file by name only
 * ("Can list", decision AD82: 403 `list_only`), and the access request the
 * refusal names, sent in workspace `workspaceId`.
 */
export interface ListedRefusal {
  workspaceId: string;
  request: RequestAccessInput;
}

/**
 * Data-access contract for the shared <FileContentRenderer>.
 *
 * Each surface provides its own implementation — the live workspace (`packages/ui/src/files/runtime`)
 * vs. a project git-ref view (`packages/ui/src/files/project`) — so the renderer itself
 * stays presentation-only and never imports a feature's hooks or API directly.
 *
 * `useFileContent` / `useBinaryBlob` are React hooks: the renderer calls them
 * unconditionally at the top level on every render, so adapter implementations
 * must obey the rules of hooks (no conditional calls inside them).
 */
/**
 * What `FileSource.save` resolves when the write saved nothing because it went
 * to a person as a suggestion, and the source already said so. The viewer
 * shows no "Saved" state and puts the file's own content back in the editor:
 * the change lives in the suggestion, and a second save would send it again.
 */
export const FILE_SAVE_SUGGESTED = 'suggested';

export interface FileSource {
  /**
   * Stable identity of this source's hook implementation, unique per
   * implementation. `FileContentRenderer` and `FilePreviewModal` call the
   * source's hooks at fixed positions, so a provider that swaps the source
   * between renders (the sandbox explorer swaps a live source for the parked
   * mirror source, and back) replaces the hook list under those positions.
   * React then compares the new `useCallback` deps against the previous hook's
   * state at the same slot and throws `Cannot read properties of undefined
   * (reading 'length')` in `areHookInputsEqual`. Consumers therefore key the
   * rendered viewer on this id so a swap remounts it instead of reusing the
   * other implementation's hook state.
   */
  id: string;
  useFileContent: (filePath: string | null) => FileContentResult;
  useBinaryBlob: (filePath: string | null) => BinaryBlobResult;
  /** Download the file to the user's machine. */
  download: (filePath: string, fileName: string) => Promise<unknown>;
  /** The file's bytes, once, outside React: Copy file, Print and dragging out. */
  read?: (filePath: string) => Promise<Blob>;
  /** Persist edited text content. Read-only sources may reject. */
  upload: (file: File | Blob, targetPath?: string) => Promise<unknown>;
  /**
   * Save an edit over the file at `filePath`. When present the viewer uses it
   * instead of `upload`, so a source can refuse a save over a file someone
   * changed since it was read (a conditional write) rather than clobber it.
   */
  editablePreview?: boolean;
  /**
   * Resolves {@link FILE_SAVE_SUGGESTED} when the write saved nothing and went
   * to a person as a suggestion, which the source announced itself. May
   * resolve `{ revision }`: the version it wrote, the condition of the next
   * save of the same draft.
   */
  save?: (filePath: string, file: File, revision?: string) => Promise<unknown>;
  /**
   * The version the bytes of `blob` are (a Blob this source's `useBinaryBlob`
   * read), or undefined when the source does not know: the `revision` a
   * binary editor's save names, bound to the bytes its draft was made from.
   */
  versionOf?: (blob: Blob) => string | undefined;
  /**
   * A save of this file becomes a suggestion a person reviews (the caller may
   * only read it): the viewer names the save action "Suggest".
   */
  suggests?: boolean;
  /**
   * Every byte the viewer shows comes from this source, which owns the
   * authorization. Previewers that otherwise read a sandbox path themselves
   * (spreadsheets, SQLite, the HTML frame, PDF export) read the source's
   * bytes instead, or stay off. Set for sources with no session runtime behind
   * them, such as the project's Files.
   */
  bytesOnly?: boolean;
  /**
   * Whose Workspace Volume these bytes come from, so an HTML page's relative
   * assets are read from it too: `'open'` the open session's (its computer
   * does not run), or an explicit session's.
   */
  volumeOwner?: SessionWorkspaceVolume | 'open';
  /**
   * The `fileOwnerScope` of the session these files belong to, when it is not
   * the active one: the viewer reads that session's captions, never the
   * active session's caption at the same path.
   */
  captionScope?: string;
  /**
   * Clickable path breadcrumbs shown in the header (when `showHeader`). These
   * are store-coupled per surface (each feature navigates its own file store),
   * so the adapter supplies the right one. Omit to render no breadcrumbs.
   */
  Breadcrumbs?: ComponentType<{ filePath: string }>;
  /**
   * Re-read a file on demand — the viewer's Refresh. Only a source whose files
   * can change underneath the viewer supplies it (the live workspace); a
   * git-ref view is fixed, so it omits this and the control is not shown.
   * `reloadKey` goes to `<FileContentRenderer reloadKey>`.
   */
  useRefresh?: (filePath: string | null) => FileRefreshResult;
  /**
   * The page's shared image store (R38), for a source whose paths are the live
   * sandbox's: a raster image draws from the bytes another surface (the image
   * card, a `show` card) already loaded, else is read once as bytes. A source
   * with other paths (a git ref, a Drive, a share) omits it.
   */
  useSharedImage?: (filePath: string | null, sha256?: string | null) => SharedImageResult;
  /**
   * A video or audio file of the live sandbox, played by the browser as a
   * stream instead of read whole as a Blob. A source without a computer omits
   * it, and the viewer reads the Blob.
   */
  useMediaStream?: (filePath: string | null) => MediaStreamResult;
  /**
   * The "Can list" refusal of the read of `filePath` ({@link ListedRefusal}),
   * or null. The preview then shows Request access in place of the file, and
   * no Download or History. A source whose files never show by name only
   * omits it.
   */
  useListedRefusal?: (filePath: string | null) => ListedRefusal | null;
}

export interface MediaStreamResult {
  /** The browser plays the file from the computer; nothing reads it as a Blob. */
  active: boolean;
  /** The address to play; null while it is authorized. */
  url: string | null;
  /** The media element's `onError`: the stream failed, so read the file as a Blob (or show `error`). */
  onError: () => void;
  /** Why an active stream cannot play. The viewer shows it with `retry`: nothing reads the file as a Blob. */
  error?: string | null;
  retry?: () => void;
  /** The file in the Drive page, for a file of a session's Drive mount. */
  driveLink?: string | null;
}

export interface SharedImageResult {
  url: string | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
}

export interface FileRefreshResult {
  refresh: () => void;
  refreshing: boolean;
  reloadKey: number;
}

const FileSourceContext = createContext<FileSource | null>(null);

export function FileSourceProvider({
  value,
  children,
}: {
  value: FileSource;
  children: ReactNode;
}) {
  return <FileSourceContext.Provider value={value}>{children}</FileSourceContext.Provider>;
}

export function useFileSource(): FileSource {
  const ctx = useContext(FileSourceContext);
  if (!ctx) {
    throw new Error('useFileSource: a <FileSourceProvider> must wrap <FileContentRenderer>');
  }
  return ctx;
}

/**
 * `current`, except while the viewer it feeds holds unsaved edits: then the
 * source the draft was opened from. A source that swaps meanwhile (a computer
 * that starts or stops: the Workspace Volume or the box) would remount the
 * viewer, or reload its bytes and change where Save writes, and drop the
 * edits. Pass the returned `onUnsavedChange` to the viewer.
 */
export function useHeldFileSource(
  current: FileSource,
  onUnsavedChange?: (unsaved: boolean) => void,
): { source: FileSource; onUnsavedChange: (unsaved: boolean) => void } {
  // Set only when the viewer reports, never while rendering: a source built anew on each render must not loop.
  const [held, setHeld] = useState<FileSource | null>(null);
  const source = held ?? current;
  const shown = useRef(source);
  useLayoutEffect(() => {
    shown.current = source;
  });
  const report = useCallback(
    (value: boolean) => {
      setHeld(value ? (prev) => prev ?? shown.current : null);
      onUnsavedChange?.(value);
    },
    [onUnsavedChange],
  );
  return { source, onUnsavedChange: report };
}
