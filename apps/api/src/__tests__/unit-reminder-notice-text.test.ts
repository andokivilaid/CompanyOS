import { describe, expect, test } from 'bun:test';
import { reminderNoticeText } from '../projects/lib/trigger-fire';

describe('reminderNoticeText', () => {
  test('drops the "Remind me about:" lead and one end period', () => {
    expect(reminderNoticeText('Remind me about: the totals.')).toBe('Reminder: the totals. Reply to pick it up.');
  });
  test('keeps any other text', () => {
    expect(reminderNoticeText('  Check the invoices  ')).toBe('Reminder: Check the invoices. Reply to pick it up.');
  });
  test('an empty prompt still reads as a sentence', () => {
    expect(reminderNoticeText('Remind me about: ')).toBe('Reminder. Reply to pick it up.');
  });
});

test('a long reply becomes one short line', () => {
  const text = reminderNoticeText(`Remind me about: ${'word '.repeat(80)}\n\nmore`);
  expect(text.length).toBeLessThanOrEqual(200);
  expect(text).not.toContain('\n');
  expect(text.startsWith('Reminder: word word')).toBe(true);
});
