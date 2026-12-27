import { describe, expect, test } from 'bun:test';
import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import { reactionAnswerOption, slackReactionEmoji } from './reactions';

const question = (labels: string[], extra: Partial<RuntimeQuestion> = {}): RuntimeQuestion =>
  ({ question: 'Ship it?', header: 'Ship', options: labels.map((label) => ({ label })), ...extra }) as RuntimeQuestion;

describe('slackReactionEmoji', () => {
  test.each([
    ['white_check_mark', '✅'],
    ['ballot_box_with_check', '☑️'],
    ['heavy_check_mark', '✔️'],
    ['+1', '👍'],
    ['thumbsup', '👍'],
    ['ok_hand', '👌'],
    ['x', '❌'],
    ['-1', '👎'],
    ['thumbsdown', '👎'],
    ['heavy_multiplication_x', '✖️'],
    ['no_entry_sign', '🚫'],
  ])('%s → %s', (name, emoji) => {
    expect(slackReactionEmoji(name)).toBe(emoji);
  });

  test('a skin tone is dropped', () => {
    expect(slackReactionEmoji('+1::skin-tone-4')).toBe('👍');
  });

  test.each(['eyes', 'heart', 'tada', 'constructor', 'toString', ''])('%s answers nothing', (name) => {
    expect(slackReactionEmoji(name)).toBeNull();
  });
});

describe('reactionAnswerOption', () => {
  const yesNo = [question(['Yes, deploy', 'No, wait'])];

  test('a yes reaction picks the one yes option', () => {
    expect(reactionAnswerOption('white_check_mark', yesNo)).toBe(0);
    expect(reactionAnswerOption('+1::skin-tone-2', yesNo)).toBe(0);
  });

  test('a no reaction picks the one no option', () => {
    expect(reactionAnswerOption('x', yesNo)).toBe(1);
    expect(reactionAnswerOption('-1', [question(['Approve', 'Cancel', 'Later'])])).toBe(1);
  });

  test('another reaction answers nothing', () => {
    expect(reactionAnswerOption('eyes', yesNo)).toBeNull();
  });

  test('no option reads that way: nothing', () => {
    expect(reactionAnswerOption('white_check_mark', [question(['Staging', 'Production'])])).toBeNull();
  });

  test('two options read that way: nothing, never a guess', () => {
    expect(reactionAnswerOption('white_check_mark', [question(['Yes, staging', 'Yes, production', 'No'])])).toBeNull();
  });

  test('a multi-select answers nothing', () => {
    expect(reactionAnswerOption('white_check_mark', [question(['Yes', 'No'], { multiple: true })])).toBeNull();
  });

  test('several questions answer nothing', () => {
    expect(reactionAnswerOption('white_check_mark', [question(['Yes', 'No']), question(['Yes', 'No'])])).toBeNull();
  });

  test('a question with no options answers nothing', () => {
    expect(reactionAnswerOption('white_check_mark', [question([])])).toBeNull();
    expect(reactionAnswerOption('white_check_mark', [])).toBeNull();
  });
});
