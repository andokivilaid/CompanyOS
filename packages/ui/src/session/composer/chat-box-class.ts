import { COMPOSER_RAISED_CARD_CLASS } from './composer';

/**
 * The card of a one-row chat box (`SessionChatInput inline`): the Agent's chat, a thread, a task, and
 * the session beside a review are the same input. A pill while it holds one line, a card once it wraps.
 */
export const CHAT_BOX_CARD_CLASS =
  `${COMPOSER_RAISED_CARD_CLASS} data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full`;
