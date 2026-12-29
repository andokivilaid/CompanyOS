import type { BotMessage } from '@kortix/sdk';

import { markdownToPlainText } from '../spaces/space-timeline';
import { parseReply, postWords } from './bot-conversation-items';

/** One result of "Find in this chat": a line of the message, split around the match. */
export interface ChatHit {
  key: string;
  messageId: string;
  at: string;
  text: string;
  before: string;
  match: string;
  after: string;
  file?: true;
}

/** How much of the message stands before the match (characters). */
const LEAD = 32;

/** A message as plain words: an answer without its markup, a person's without the quote it opens with. Pure. */
export const plainWords = (message: Pick<BotMessage, 'author' | 'text'>) =>
  message.author === 'agent' ? markdownToPlainText(postWords(message.text)) : parseReply(message.text).text;

function around(text: string, query: string): Pick<ChatHit, 'before' | 'match' | 'after'> | null {
  if (!query) return { before: text, match: '', after: '' };
  const at = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (at < 0) return null;
  // From a word's start, so no line opens on half a word.
  const cut = Math.max(0, at - LEAD);
  const space = cut > 0 ? text.indexOf(' ', cut) : -1;
  const from = space >= 0 && space < at ? space + 1 : cut;
  return { before: `${from > 0 ? '…' : ''}${text.slice(from, at)}`, match: text.slice(at, at + query.length), after: text.slice(at + query.length, at + query.length + 200) };
}

/** The messages that hold `query`, newest first; none for less than two letters. Pure. */
export function chatMatches(messages: readonly BotMessage[], query: string): ChatHit[] {
  const wanted = query.trim();
  if (wanted.length < 2) return [];
  return messages.toReversed().flatMap((message) => {
    if (message.source === 'notice') return [];
    const text = plainWords(message).replace(/\s+/g, ' ').trim();
    const parts = around(text, wanted);
    return parts ? [{ key: message.message_id, messageId: message.message_id, at: message.created_at, text, ...parts }] : [];
  });
}

/** Every file the Agent handed over, newest first, once per path. Pure. */
export function chatFiles(messages: readonly BotMessage[], query: string): ChatHit[] {
  const seen = new Set<string>();
  return messages.toReversed().flatMap((message) =>
    message.author !== 'agent'
      ? []
      : (message.files ?? []).flatMap((file) => {
          const name = file.path.replace(/\/+$/, '').split('/').pop() || file.path;
          const parts = around(name, query.trim());
          if (seen.has(file.path) || !parts) return [];
          seen.add(file.path);
          return [{ key: `${message.message_id}:${file.path}`, messageId: message.message_id, at: message.created_at, text: file.path, file: true as const, ...parts }];
        }),
  );
}
