import { createContext, useContext } from 'react';

import type { ConversationItem } from './bot-conversation-items';

/**
 * What a message of a threaded chat can do beyond Copy and Reply. One context
 * and not one prop each: only the rows' menus and quotes read it. Its value
 * never changes while the chat is open (the functions read the newest
 * messages), so it redraws no row.
 */
export interface ChatActions {
  /** A message in full, as plain words; null when it is not loaded. */
  messageText: (messageId: string) => string | null;
  /** The Agent handed over this file before that message: the card says "Updated". */
  sentBefore: (path: string, messageId: string | undefined) => boolean;
  /** The address of a message; null for one that is not stored yet. */
  linkOf: (item: ConversationItem) => string | null;
  /** Put an old message of the person in the box again. Absent: the viewer cannot write. */
  useAgain?: (text: string) => void;
  /** Send the question of an answer once more. */
  askAgain?: (item: ConversationItem) => void;
  /** Tell the Agent what is wrong with an answer. */
  notRight?: (item: ConversationItem) => void;
}

export const ChatActionsContext = createContext<ChatActions | null>(null);
export const useChatActions = () => useContext(ChatActionsContext);
