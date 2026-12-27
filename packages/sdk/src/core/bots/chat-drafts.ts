/**
 * The agent's chat message while it is written. The agent answers a chat with
 * `kortix board post`; its computer sends the text of that post as the model
 * writes it (`kortix.chat.draft`, `SessionChatDraft`). A chat draws the draft
 * until the stored message that carries it lands, and the message then takes
 * its place (`adopted`), so the words are drawn once and never jump. Pure.
 */
import type { BotMessage } from '../rest/projects-client/bots';
import type { SessionChatDraft } from '../session/control-stream';

/** One message on its way, not stored yet. */
export interface BotChatDraft {
  /** One id for the whole life of the draft. */
  draftId: string;
  /** The session that writes it. */
  sessionId: string;
  /** `writing`, then `sent` once it is posted and the stored message is there to read. */
  state: 'writing' | 'sent';
  /** The whole text so far. */
  text: string;
  /** When this client first saw it (ISO 8601). */
  startedAt: string;
  /** The messages its session had already posted then: none of them is this one. */
  before: readonly string[];
}

export interface BotChatDrafts {
  /** In the order they started. */
  drafts: readonly BotChatDraft[];
  /** Stored message id → the draft it took the place of. */
  adopted: ReadonlyMap<string, string>;
}

export const NO_CHAT_DRAFTS: BotChatDrafts = { drafts: [], adopted: new Map() };

const postsOf = (messages: readonly BotMessage[], sessionId: string) =>
  messages.filter((message) => message.author === 'agent' && message.source !== 'notice' && message.session_id === sessionId);

/** One frame of session `sessionId`. `messages`: the chat's stored messages now. The same object when it changes nothing. */
export function applyChatDraft(state: BotChatDrafts, sessionId: string, frame: SessionChatDraft, messages: readonly BotMessage[], now: string): BotChatDrafts {
  const known = state.drafts.find((draft) => draft.draftId === frame.draftId);
  if (frame.state === 'failed') return known ? { ...state, drafts: state.drafts.filter((draft) => draft !== known) } : state;
  if (known) {
    if (known.state === frame.state && known.text === frame.text) return state;
    const next: BotChatDraft = { ...known, state: frame.state, text: frame.text };
    return { ...state, drafts: state.drafts.map((draft) => (draft === known ? next : draft)) };
  }
  // An end with no beginning: this client joined after it was written, and reads the stored message.
  if (frame.state === 'sent' || [...state.adopted.values()].includes(frame.draftId)) return state;
  const before = postsOf(messages, sessionId).map((message) => message.message_id);
  return { ...state, drafts: [...state.drafts, { draftId: frame.draftId, sessionId, state: frame.state, text: frame.text, startedAt: now, before }] };
}

/**
 * Hands each draft's place to the stored message that carries it. While it is
 * written, only the same text is that message. Once it is sent, the server may
 * have changed the text, so its session's first new post is. The same object
 * when no message landed.
 */
export function adoptChatDrafts(state: BotChatDrafts, messages: readonly BotMessage[]): BotChatDrafts {
  if (state.drafts.length === 0) return state;
  const adopted = new Map(state.adopted);
  const drafts = state.drafts.filter((draft) => {
    const fresh = postsOf(messages, draft.sessionId).filter((message) => !adopted.has(message.message_id) && !draft.before.includes(message.message_id));
    const stored =
      fresh.find((message) => message.text.trim() === draft.text) ??
      (draft.state === 'sent' ? (fresh.find((message) => message.text.trim().startsWith(draft.text)) ?? fresh[0]) : undefined);
    if (!stored) return true;
    adopted.set(stored.message_id, draft.draftId);
    return false;
  });
  return drafts.length === state.drafts.length ? state : { drafts, adopted };
}

/** Without the drafts `gone` names. The same object when it names none. */
export function dropChatDrafts(state: BotChatDrafts, gone: (draft: BotChatDraft) => boolean): BotChatDrafts {
  const drafts = state.drafts.filter((draft) => !gone(draft));
  return drafts.length === state.drafts.length ? state : { ...state, drafts };
}
