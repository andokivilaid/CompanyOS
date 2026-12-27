/**
 * The pure rules of message reactions: which keys and emoji are valid, and
 * which emoji answers which option of a question. No I/O: unit-tested alone.
 */
import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import { isUuid } from '../../shared/validate';

/** The emoji a chip or the Review card records when it picks an option. */
export const PICK_EMOJI = '☑️';

export const YES_EMOJI: ReadonlySet<string> = new Set(['✅', '👍', '✔️', '☑️', '👌']);
export const NO_EMOJI: ReadonlySet<string> = new Set(['❌', '👎', '✖️', '🚫']);
const YES_LABEL = /^(yes|yep|yeah|approve|approved|confirm|continue|proceed|go|go ahead|ok|okay|sure|do it|ship it|accept|allow|send|send it|merge|open it|looks good|lgtm)\b/i;
const NO_LABEL = /^(no|nope|reject|decline|cancel|stop|skip|don'?t|do not|deny|not now|hold|wait|abort)\b/i;
const MESSAGE_KEY = /^(root|(?:reply|message):[A-Za-z0-9_-]{1,64})$/;
const QUESTION_PREFIX = 'question:';
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

/** How many lines of reactions one turn's context carries at most. */
export const REACTIONS_TURN_MAX_LINES = 5;

export type AnswerIntent = 'yes' | 'no';

/**
 * A key that names a message inside a thread: `root` (its first message),
 * `reply:<message id>` (an agent reply), `message:<message id>` (a person's
 * later message) or `question:<uuid>` (an agent question).
 */
export function isMessageKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (MESSAGE_KEY.test(value)) return true;
  // `question:<id>`: the id is a lowercase UUID (shared/validate.ts holds the one UUID check).
  const id = value.startsWith(QUESTION_PREFIX) ? value.slice(QUESTION_PREFIX.length) : '';
  return isUuid(id) && id === id.toLowerCase();
}

/** One emoji (a sequence counts as one): 1-32 characters, at least one pictograph, no whitespace or markup. */
export function isReactionEmoji(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 32 && PICTOGRAPH.test(value) && !/[\s<>:@#]/.test(value);
}

/** The pending question id a `question:<uuid>` key names. Null: another key. */
export function questionIdOfKey(messageKey: string): string | null {
  return messageKey.startsWith('question:') ? messageKey.slice('question:'.length) : null;
}

/** True for the key of an agent reply (`reply:<message id>`). */
export function isReplyKey(messageKey: string): boolean {
  return messageKey.startsWith('reply:');
}

/**
 * What the agent hears when a person answers its latest reply with a yes/no
 * reaction: who, the emoji, and how to read it. Hidden context, never drawn.
 */
export function confirmText(name: string, emoji: string, intent: AnswerIntent): string {
  return `${name} reacted ${emoji} to your last reply. Read it as their answer: ${intent === 'yes' ? 'yes' : 'no'}.`;
}

/** What an emoji says as an answer: yes, no, or nothing. */
export function answerIntent(emoji: string): AnswerIntent | null {
  if (YES_EMOJI.has(emoji)) return 'yes';
  if (NO_EMOJI.has(emoji)) return 'no';
  return null;
}

/** The one question a tap can answer: a single single-choice question. Null: it needs the full card. */
export function tappableQuestion(questions: readonly RuntimeQuestion[]): RuntimeQuestion | null {
  const [question] = questions;
  if (questions.length !== 1 || !question || question.multiple || question.options.length === 0) return null;
  return question;
}

/** The option whose label reads as `intent`, when exactly one does. Never a guess. */
export function optionForIntent(question: RuntimeQuestion, intent: AnswerIntent): string | null {
  const pattern = intent === 'yes' ? YES_LABEL : NO_LABEL;
  const matches = question.options.filter((option) => pattern.test(option.label.trim()));
  return matches.length === 1 ? matches[0]!.label : null;
}

/**
 * A member-written name as an agent may read it: one quoted line of at most
 * 60 characters, with no control or invisible characters, so it can never
 * start a line of its own in a system prompt. Empty: nothing usable.
 */
export function contextName(raw: string | null | undefined): string {
  const flat = (raw ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return flat ? JSON.stringify(flat) : '';
}
