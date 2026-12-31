'use client';

import { createContext, type ReactNode, useContext } from 'react';

import type { FileOwner } from '../../internal/stores/file-preview-store';

export interface OverPage {
  /** The session whose chat stands beside the file. */
  from: FileOwner;
  /** Moves what is shown to the page's right panel and closes the window. */
  toPanel: () => void;
  /** That session works now. */
  working: boolean;
}

const OverPageContext = createContext<OverPage | null>(null);

/** Around a viewer in the window over the page (`FileOverPage`): the window's own bar names what is shown and holds full screen, and the chat beside it owns close. A viewer marks its toolbar `data-viewer-bar`, which that bar can hide; `data-viewer-bar="keep"` stays, for what the reader must see. */
export function OverPageProvider({ value, children }: { value: OverPage; children: ReactNode }) {
  return <OverPageContext.Provider value={value}>{children}</OverPageContext.Provider>;
}

/** Null: the viewer is not in that window. */
export const useOverPage = (): OverPage | null => useContext(OverPageContext);

const OpensInPanelContext = createContext(false);

/** Around the content of a right panel: a file it names opens in that panel, not over the page. */
export function OpensInPanelProvider({ children, on = true }: { children: ReactNode; on?: boolean }) {
  return <OpensInPanelContext.Provider value={on}>{children}</OpensInPanelContext.Provider>;
}

export const useOpensInPanel = (): boolean => useContext(OpensInPanelContext);
