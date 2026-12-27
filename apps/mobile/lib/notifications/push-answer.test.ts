import { describe, expect, test } from 'bun:test';

import { ANSWER_NO_ACTION, ANSWER_YES_ACTION, pushAnswerFor } from './push';

const ASK = 'question:00000000-0000-4000-8000-0000000000aa';
/** A yes/no question push (apps/api/src/notifications/push-payload.ts). */
const DATA = {
  notificationId: 'note-1',
  kind: 'question',
  type: 'question',
  projectId: 'proj-1',
  sessionId: 'sess-1',
  triggerSlug: null,
  url: '/projects/proj-1/sessions/sess-1?notification=note-1',
  answer: { askId: ASK, yes: 'Yes, deploy', no: 'Not now' },
};

describe('pushAnswerFor — the option a notification button sends', () => {
  test('Yes and No map to the labels in data.answer', () => {
    const base = { projectId: 'proj-1', sessionId: 'sess-1', notificationId: 'note-1', askId: ASK };
    expect(pushAnswerFor(ANSWER_YES_ACTION, DATA)).toEqual({ ...base, label: 'Yes, deploy' });
    expect(pushAnswerFor(ANSWER_NO_ACTION, DATA)).toEqual({ ...base, label: 'Not now' });
  });

  test('the default tap and other actions answer nothing', () => {
    expect(pushAnswerFor('expo.modules.notifications.actions.DEFAULT', DATA)).toBeNull();
    expect(pushAnswerFor('com.apple.UNNotificationDismissActionIdentifier', DATA)).toBeNull();
    expect(pushAnswerFor('option_0', DATA)).toBeNull();
  });

  test('a push without a valid answer, or of another kind, answers nothing', () => {
    const { answer: _answer, ...noAnswer } = DATA;
    expect(pushAnswerFor(ANSWER_YES_ACTION, noAnswer)).toBeNull();
    expect(pushAnswerFor(ANSWER_YES_ACTION, { ...DATA, answer: { askId: ASK, no: 'No' } })).toBeNull();
    expect(pushAnswerFor(ANSWER_YES_ACTION, { ...DATA, answer: { askId: 'permission:1', yes: 'Yes', no: 'No' } })).toBeNull();
    expect(pushAnswerFor(ANSWER_YES_ACTION, { ...DATA, kind: 'permission', type: 'permission' })).toBeNull();
    expect(pushAnswerFor(ANSWER_YES_ACTION, { ...DATA, projectId: '' })).toBeNull();
    expect(pushAnswerFor(ANSWER_YES_ACTION, null)).toBeNull();
  });
});
