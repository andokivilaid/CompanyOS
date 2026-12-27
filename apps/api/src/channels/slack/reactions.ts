import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import { answerIntent, optionForIntent, tappableQuestion } from '../../projects/surface';

/**
 * Slack reaction names that answer a question, as the emoji the server's
 * yes/no rule reads (`answerIntent`, projects/message-reactions/service.ts).
 */
const SLACK_REACTION_EMOJI: Readonly<Record<string, string>> = {
  white_check_mark: '✅',
  ballot_box_with_check: '☑️',
  heavy_check_mark: '✔️',
  '+1': '👍',
  thumbsup: '👍',
  ok_hand: '👌',
  x: '❌',
  '-1': '👎',
  thumbsdown: '👎',
  heavy_multiplication_x: '✖️',
  no_entry_sign: '🚫',
};

/** The emoji a Slack reaction name stands for, skin tone dropped (`+1::skin-tone-2`). Null: not an answering reaction. */
export function slackReactionEmoji(name: string): string | null {
  const base = name.split('::')[0] ?? '';
  return Object.hasOwn(SLACK_REACTION_EMOJI, base) ? SLACK_REACTION_EMOJI[base]! : null;
}

/**
 * The option index a reaction picks on a posted question: the questions are
 * one single-choice question, the reaction reads as yes or no, and exactly one
 * option label reads the same way. Null: the reaction answers nothing.
 */
export function reactionAnswerOption(name: string, questions: readonly RuntimeQuestion[]): number | null {
  const emoji = slackReactionEmoji(name);
  const intent = emoji ? answerIntent(emoji) : null;
  const question = intent ? tappableQuestion(questions) : null;
  const label = question && intent ? optionForIntent(question, intent) : null;
  if (!question || label === null) return null;
  const index = question.options.findIndex((option) => option.label === label);
  return index >= 0 ? index : null;
}
