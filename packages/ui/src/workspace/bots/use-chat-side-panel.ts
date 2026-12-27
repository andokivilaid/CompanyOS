'use client';

import { useEffect } from 'react';

import { registerChatSidePanel, useChatSidePanelStore, type ChatSidePanelTarget } from '../../internal/stores/chat-side-panel-store';
import { useKortixComputerStore } from '../../internal/stores/kortix-computer-store';

/**
 * The right panel of the chat on screen, for what the chat opens (a file, an
 * artifact). `scope`: the chat; another one closes the panel. Returns what it
 * shows, or null. A null `scope` is a chat on a session, whose own panel opens
 * these: it registers nothing, also while that session boots.
 */
export function useChatSidePanel(scope: string | null): ChatSidePanelTarget | null {
  useEffect(() => (scope === null ? undefined : registerChatSidePanel()), [scope]);
  return useChatSidePanelStore((state) => state.target);
}

/**
 * Full screen of the panel that shows a file (the viewer's expand button): the
 * panel covers the whole chat page, as on a session page. It is the same
 * panel, restyled. Closing the file, or leaving the page, ends full screen.
 */
export function usePanelFullScreen(fileOpen: boolean): boolean {
  const isExpanded = useKortixComputerStore((state) => state.isExpanded);
  const toggleExpanded = useKortixComputerStore((state) => state.toggleExpanded);
  useEffect(() => {
    if (isExpanded && !fileOpen) toggleExpanded();
  }, [isExpanded, fileOpen, toggleExpanded]);
  useEffect(
    () => () => {
      if (useKortixComputerStore.getState().isExpanded) useKortixComputerStore.getState().toggleExpanded();
    },
    [],
  );
  return isExpanded && fileOpen;
}
