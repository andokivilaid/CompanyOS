/** The session's file preview sheet (web `useFilePreviewStore`); `ToolFilePreviewHost` renders it. */
import { create } from 'zustand';

import type { FileCaption, MediaItem } from '@/lib/files/media-items';

export type { FileCaption };

export interface ToolFilePreviewState {
  path: string | null;
  owner: string | null;
  name: string | null;
  line: number | undefined;
  /** The images and videos to swipe between, the open one among them; null for a lone file. */
  gallery: readonly MediaItem[] | null;
  /** The caption of this open; null for every file opened without one. */
  caption: FileCaption | null;
  /** The mounted composer's "Add to chat" (mentions the path); null while no composer is mounted. */
  addToChat: ((path: string) => void) | null;
  openPreview: (path: string, line?: number, caption?: FileCaption, owner?: string, name?: string) => void;
  /** Opens the full view on `item`, with `gallery` on either side of it. */
  openMedia: (item: MediaItem, gallery: readonly MediaItem[], owner?: string) => void;
  closePreview: () => void;
  setAddToChat: (addToChat: ((path: string) => void) | null) => void;
}

export const useToolFilePreviewStore = create<ToolFilePreviewState>()((set) => ({
  path: null,
  owner: null,
  name: null,
  line: undefined,
  gallery: null,
  caption: null,
  addToChat: null,
  openPreview: (path, line, caption, owner, name) => set({ path, line, gallery: null, caption: caption ?? null, owner: owner ?? null, name: name ?? null }),
  openMedia: (item, gallery, owner) => set({ path: item.path || item.uri || null, name: item.name, line: undefined, gallery, caption: item.caption ?? null, owner: owner ?? null }),
  closePreview: () => set({ path: null, owner: null, name: null, line: undefined, gallery: null, caption: null }),
  setAddToChat: (addToChat) => set({ addToChat }),
}));
