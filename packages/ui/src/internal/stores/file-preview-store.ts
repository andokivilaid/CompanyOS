import { useOpensInPanel, useOverPage } from '../../files/viewer/over-page';
import { openInChatSidePanel } from './chat-side-panel-store';
import { openFileOverPage } from './file-over-page-store';
import { useFilePreviewRequested } from './file-preview-requested';
import { getActivePanelSessionId, openFileInSessionPanel } from './session-browser-store';
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { sessionDriveMountPath } from '../files/session-drive-files';
import { useSessionIds } from '../../providers/session-ids';
import { useKortixComputerStore } from './kortix-computer-store';
import { create } from 'zustand';

/**
 * What the full-screen viewer shows under a file opened with one: a generated
 * image's prompt (`text`) and the model that made it.
 */
export interface FileCaption {
  text: string;
  model?: string | null;
  /**
   * The sha256 of the image's bytes (R38): the viewer draws those bytes from
   * the shared store at once, with no read.
   */
  sha256?: string;
}

/**
 * One key per sandbox file, with or without the `/workspace/` prefix. A file
 * of another session (`scope`, `fileOwnerScope`) keys apart from the same path
 * of the active one.
 */
export function fileCaptionKey(path: string, scope?: string): string {
  const key = path.trim().replace(/^\/?workspace\//, '').replace(/^\/+/, '');
  return scope ? `${scope}:${key}` : key;
}

export interface FileOwner {
  projectId: string;
  sessionId: string;
}

/** One name per session whose files open beside another session. */
export function fileOwnerScope({ projectId, sessionId }: FileOwner): string {
  return `session:${projectId}:${sessionId}`;
}

/** The query key prefix of every read of `owner`'s files, text and bytes. */
export function sessionFilesKey({ projectId, sessionId }: FileOwner): readonly unknown[] {
  return ['session-file', projectId, sessionId];
}

/** The query key of `owner`'s bytes at `path`. */
export function sessionBlobKey(owner: FileOwner, path: string | null): readonly unknown[] {
  return [...sessionFilesKey(owner), 'blob', path];
}

interface FilePreviewState {
  /** Explicit owner for a file opened from an embedded session. Never the active runtime. */
  owner: FileOwner | null;
  /** Whether the preview dialog is open */
  isOpen: boolean;
  /** Path of the file currently being previewed */
  filePath: string | null;
  /** Optional line number to highlight */
  lineNumber?: number;
  /**
   * Captions of the files opened with one, by `fileCaptionKey`. Kept after
   * the open: the session panel's viewer, the Files explorer and this dialog
   * all read it for the path they show.
   */
  captions: Record<string, FileCaption>;

  /**
   * Open the preview dialog with the given file; `caption` shows under it in the viewer.
   * `from`: the session whose chat names it. The file opens over the page beside that
   * chat (`FileOverPage`) where the page can show one; absent, it opens in the panel.
   */
  openPreview: (filePath: string, lineNumber?: number, caption?: FileCaption, owner?: FileOwner, from?: FileOwner) => void;
  /** Close the preview dialog */
  closePreview: () => void;
}

export const useFilePreviewStore = create<FilePreviewState>((set) => ({
  owner: null,
  isOpen: false,
  filePath: null,
  lineNumber: undefined,
  captions: {},

  openPreview: (filePath, lineNumber, caption, owner, from) => {
    if (caption) set((s) => ({ captions: { ...s.captions, [fileCaptionKey(filePath, owner && fileOwnerScope(owner))]: caption } }));
    if (from && openFileOverPage({ target: { kind: 'file', path: filePath, line: lineNumber, ...(owner ? { owner } : {}) }, from })) return;
    // Inside a session the file opens in the panel's detail layer — the THING,
    // not the file manager around it (see easy-panel.tsx's handleOpenOutput).
    // `…Silently` because Easy must never write `viewBySession`: that key is
    // Advanced's resume point, and session-layout.tsx promises Easy leaves it
    // untouched. The modal below is the fallback for surfaces with no side
    // panel — the dashboard and project pages.
    const sessionId = getActivePanelSessionId();
    if (sessionId && !owner) {
      openFileInSessionPanel(sessionId, filePath, lineNumber);
      return;
    }
    // An Agent chat or a channel: the same file opens in that page's right panel.
    if (openInChatSidePanel({ kind: 'file', path: filePath, ...(owner ? { owner } : {}) })) return;
    set({ isOpen: true, filePath, lineNumber, owner: owner ?? null });
  },

  closePreview: () => {
    set({ isOpen: false, filePath: null, lineNumber: undefined, owner: null });
  },
}));

useFilePreviewStore.subscribe((state) => {
  if (state.isOpen) useFilePreviewRequested.setState(true);
});

/**
 * The caption the viewer shows under `filePath`, when it was opened with one.
 * The live state on both snapshots: a static render (tests, a prerender)
 * reads what was opened, not the store's initial state.
 */
export function useFileCaption(filePath: string, scope?: string): FileCaption | undefined {
  const key = fileCaptionKey(filePath, scope);
  const read = () => useFilePreviewStore.getState().captions[key];
  return useSyncExternalStore(useFilePreviewStore.subscribe, read, read);
}

/**
 * The session that wrote the chat message around it. An Agent chat and a
 * channel mount no session, and each message comes from its own one: a
 * `/workspace` path in it names a file on that session's computer.
 */
export const PostedFileOwnerContext = createContext<FileOwner | undefined>(undefined);

/** The session to read `path` from. A Drive file has none: the page's own folders serve it. Pure. */
export function postedFileOwner(path: string, owner: FileOwner | undefined): FileOwner | undefined {
  return sessionDriveMountPath(path) ? undefined : owner;
}

/**
 * The transcript owns its file paths, even when it is embedded beside another
 * session. `owner`: that session, only while it is embedded (stable per session).
 */
export function useFilePreview() {
  const open = useFilePreviewStore((s) => s.openPreview);
  const { projectId, sessionId, embedded: scoped } = useSessionIds();
  const active = useKortixComputerStore((s) => s._activeProjectSessionId);
  const posted = useContext(PostedFileOwnerContext);
  const embedded = useMemo<FileOwner | undefined>(
    () => (projectId && sessionId && (scoped || (active && sessionId !== active)) ? { projectId, sessionId } : undefined),
    [scoped, projectId, sessionId, active],
  );
  const owner = embedded ?? posted;
  // The chat this stands in: another session's, the one on screen, or the one beside a file over the page.
  const inPanel = useOpensInPanel();
  const beside = useOverPage()?.from;
  const here = useMemo<FileOwner | undefined>(
    () => (projectId && sessionId && sessionId === active ? { projectId, sessionId } : undefined),
    [projectId, sessionId, active],
  );
  const from = inPanel ? undefined : (beside ?? owner ?? here);
  /** Straight to the page's right panel. */
  const openInPanel = useCallback((path: string, line?: number, caption?: FileCaption) => {
    open(path, line, caption, embedded ?? postedFileOwner(path, posted));
  }, [open, embedded, posted]);
  const openPreview = useCallback((path: string, line?: number, caption?: FileCaption) => {
    open(path, line, caption, embedded ?? postedFileOwner(path, posted), from);
  }, [open, embedded, posted, from]);
  return { openPreview, openInPanel, embedded: !!owner, owner };
}
