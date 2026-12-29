import { create } from 'zustand';

import type { FileOwner } from './file-preview-store';
import { getActivePanelSessionId } from './session-browser-store';

/**
 * The right side panel of a chat that mounts no session: an Agent chat with
 * threads, and a channel.
 *
 * On a session page, a file intent (a card's Open, a clickable path) and a
 * link to an artifact open in the session's panel, keyed by the session. These
 * chats have no session on screen, so the same intents opened a dialog or a
 * new tab. While such a chat is mounted it registers here
 * (`useChatSidePanel`), and the intents open in its right panel instead. A
 * mounted session panel always wins.
 */
export type ChatSidePanelTarget =
  | { kind: 'file'; path: string; /** The session whose computer holds it. Absent: a Drive file. */ owner?: FileOwner }
  | { kind: 'artifact'; url: string }
  /** A session the Agent started (My Kortix's started line): its transcript, read from the stored log. */
  | { kind: 'session'; sessionId: string; title: string; /** A tool of that session's computer (the Agent page's panel only). Absent: the session itself. */ view?: 'terminal' | 'browser' };

interface ChatSidePanelState {
  /** Mounted chats that own a right panel. Usually 0 or 1. */
  hosts: number;
  /** What the panel shows, or null when it is closed. */
  target: ChatSidePanelTarget | null;
}

export const useChatSidePanelStore = create<ChatSidePanelState>(() => ({ hosts: 0, target: null }));

/** Register a mounted chat. Returns the unregister function: the last one out closes the panel. */
export function registerChatSidePanel(): () => void {
  useChatSidePanelStore.setState((s) => ({ hosts: s.hosts + 1 }));
  return () =>
    useChatSidePanelStore.setState((s) => ({
      hosts: Math.max(0, s.hosts - 1),
      target: s.hosts <= 1 ? null : s.target,
    }));
}

/** Open `target` in the chat's right panel. False when no such chat is on screen: the caller keeps its own way. */
export function openInChatSidePanel(target: ChatSidePanelTarget): boolean {
  if (getActivePanelSessionId() !== null || useChatSidePanelStore.getState().hosts === 0) return false;
  useChatSidePanelStore.setState({ target });
  return true;
}

export function closeChatSidePanel(): void {
  if (useChatSidePanelStore.getState().target) useChatSidePanelStore.setState({ target: null });
}
