import { parseArtifactUrl } from '@kortix/sdk';
import { create } from 'zustand';

import { SIDE_BY_SIDE } from '../layout/side-by-side';
import type { FileOwner } from './file-preview-store';

/** What `FileOverPage` shows: a file or an artifact, and the session whose chat stands beside it. */
export interface FileOverPageItem {
  target: { kind: 'file'; path: string; line?: number; /** As in `ChatSidePanelTarget`. */ owner?: FileOwner } | { kind: 'artifact'; url: string };
  /** The session the click came from. */
  from: FileOwner;
  /** Opens it in the page's right panel, where the usual way is not this page's own. */
  toPanel?: () => void;
}

/** The workspace that can show one (`kortix_v2_ux`), and what is open. */
export const useFileOverPageStore = create<{ projectId: string | null; shown: FileOverPageItem | null }>(() => ({ projectId: null, shown: null }));

export const closeFileOverPage = () => useFileOverPageStore.setState({ shown: null });

export function registerFileOverPageHost(projectId: string): () => void {
  useFileOverPageStore.setState({ projectId, shown: null });
  return () => useFileOverPageStore.setState((state) => (state.projectId === projectId ? { projectId: null, shown: null } : state));
}

/** False when this page has no such window, or is too narrow for two columns: the caller opens the panel. */
export function openFileOverPage(item: FileOverPageItem): boolean {
  if (useFileOverPageStore.getState().projectId !== item.from.projectId) return false;
  if (typeof window === 'undefined' || !window.matchMedia?.(SIDE_BY_SIDE).matches) return false;
  useFileOverPageStore.setState({ shown: item });
  return true;
}

/** Around a chat, the session that wrote it (`data-posted-session`): a link in it is plain DOM and reads no context. */
export const postedSession = (sessionId: string | null | undefined) => ({ 'data-posted-session': sessionId || undefined });

/** The same for a clicked link to an artifact of this workspace. */
export function openArtifactOverPage(link: Element, url: string, toPanel?: () => void): boolean {
  const { projectId } = useFileOverPageStore.getState();
  const sessionId = link.closest('[data-posted-session]')?.getAttribute('data-posted-session');
  if (!projectId || !sessionId || parseArtifactUrl(url)?.projectId !== projectId) return false;
  return openFileOverPage({ target: { kind: 'artifact', url }, from: { projectId, sessionId }, toPanel });
}
