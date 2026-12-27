'use client';

import { createContext, type ReactNode, useContext } from 'react';

const InPanelTabContext = createContext(false);

/** Around a viewer in a tabbed panel: the tab strip owns close, full screen and the sidebar's way back, so the viewer draws none of them. */
export function InPanelTabProvider({ children }: { children: ReactNode }) {
  return <InPanelTabContext.Provider value>{children}</InPanelTabContext.Provider>;
}

export const useInPanelTab = (): boolean => useContext(InPanelTabContext);
