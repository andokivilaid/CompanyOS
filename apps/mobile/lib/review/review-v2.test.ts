import { describe, expect, test } from 'bun:test';
import type { ReviewItem } from '@kortix/sdk';

import {
  alsoRevertedNumbers,
  apiErrorCode,
  askedAnchorLine,
  canReplyOn,
  changeChoices,
  dismissInput,
  isMergeChoice,
  isUnrated,
  mergeNeedsConfirm,
  riskRefusalKey,
} from './review-v2';

// Review v2's rules on mobile match web's (`packages/ui/src/workspace/review/review-v2.ts`).

type Change = Extract<ReviewItem, { kind: 'change' }>;
const change = (patch: Partial<Change> = {}, detail: Partial<Change['detail']> = {}): Change =>
  ({
    id: 'cr:1',
    kind: 'change',
    title: 'Synthetic change',
    summary: '',
    risk: 'low',
    status: 'needs_you',
    source: 'agent',
    agent: 'kortix',
    createdAt: '2026-12-01T00:00:00.000Z',
    sessionId: 's-1',
    ...patch,
    detail: { crId: '1', number: 7, advanced: {}, ...detail },
  }) as unknown as Change;

describe('choices', () => {
  test('"Merge", "Merge it" and "merge this change." run the real Merge; other labels do not', () => {
    for (const label of ['Merge', 'Merge it', 'merge this change.', ' Merge now! ']) expect(isMergeChoice(label)).toBe(true);
    for (const label of ['Merge the two sheets', 'Add a Gantt sheet', 'Do not merge']) expect(isMergeChoice(label)).toBe(false);
  });

  test('an open change offers at most three choices; a settled one none', () => {
    const options = [1, 2, 3, 4].map((n) => ({ label: `Option ${n}`, recommended: n === 1 }));
    expect(changeChoices(change({}, { options }))).toHaveLength(3);
    expect(changeChoices(change({ status: 'approved' }, { options }))).toEqual([]);
    expect(changeChoices(null)).toEqual([]);
  });
});

test('a reply needs an origin session and a change still in review', () => {
  expect(canReplyOn(change())).toBe(true);
  expect(canReplyOn(change({ sessionId: undefined }))).toBe(false);
  expect(canReplyOn(change({ status: 'dismissed' }))).toBe(false);
});

test('only high risk asks before a merge', () => {
  expect(mergeNeedsConfirm('medium')).toBe(false);
  expect(mergeNeedsConfirm('high')).toBe(true);
  expect(mergeNeedsConfirm('low')).toBe(false);
  expect(mergeNeedsConfirm('none')).toBe(false);
});

test('each refusal reason of a risk change has its own sentence', () => {
  expect(riskRefusalKey('not_content')).toBe('review.v2.riskRefused.notContent');
  expect(riskRefusalKey('high_reason')).toBe('review.v2.riskRefused.highReason');
  expect(riskRefusalKey('not_rated')).toBe('review.v2.riskRefused.notRated');
  expect(riskRefusalKey(undefined)).toBe('review.v2.riskRefused.generic');
});

test('a dismissal sends its reason and a trimmed note, or nothing', () => {
  expect(dismissInput(null, '  ')).toBeUndefined();
  expect(dismissInput('duplicate', '')).toEqual({ reason: 'duplicate' });
  expect(dismissInput(null, ' docs team owns it ')).toEqual({ note: 'docs team owns it' });
  expect(dismissInput('not_my_area', 'x'.repeat(600))?.note).toHaveLength(500);
});

test('a revert names the other requests it also undid', () => {
  expect(alsoRevertedNumbers([{ number: 4 }, { number: 6 }])).toBe('#4, #6');
  expect(alsoRevertedNumbers(undefined)).toBe('');
});

test('an API error reads its code from the error or its details', () => {
  expect(apiErrorCode({ code: 'CR_NO_SESSION' }).code).toBe('CR_NO_SESSION');
  expect(apiErrorCode({ status: 409, details: { code: 'CR_RISK_OVERRIDE_REFUSED', reason: 'not_content' } })).toEqual({
    code: 'CR_RISK_OVERRIDE_REFUSED',
    data: { code: 'CR_RISK_OVERRIDE_REFUSED', reason: 'not_content' },
  });
  expect(apiErrorCode(null).code).toBeUndefined();
});

describe('the notes pinned on a request for changes', () => {
  const t = (key: string, values?: Record<string, unknown>) => `${key.replace('review.v2.askedAnchor.', '')} ${values?.n ?? ''}`.trim();
  test('a cell reads as Sheet!Cell, a page, slide or line by its word, the file by its name only', () => {
    expect(askedAnchorLine({ path: 'data/onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'x' }, t)).toBe(
      'onboarding-tasks.xlsx · Onboarding Tasks!E5',
    );
    expect(askedAnchorLine({ path: 'onboarding-plan.docx', page: 2, note: 'x' }, t)).toBe('onboarding-plan.docx · page 2');
    expect(askedAnchorLine({ path: 'deck.pptx', slide: 4, note: 'x' }, t)).toBe('deck.pptx · slide 4');
    expect(askedAnchorLine({ path: 'src/a.ts', line: 8, note: 'x' }, t)).toBe('a.ts · line 8');
    expect(askedAnchorLine({ path: 'book.xlsx', sheet: 'Q1', note: 'x' }, t)).toBe('book.xlsx · Q1');
    expect(askedAnchorLine({ path: 'notes.md', note: 'x' }, t)).toBe('notes.md');
  });
});

describe('a change not rated yet', () => {
  test('no reasons and no level set by a person', () => {
    expect(isUnrated(change({ risk: 'medium' }, { riskReasons: undefined }))).toBe(true);
    expect(isUnrated(change({ risk: 'medium' }, { riskReasons: [] }))).toBe(false);
    expect(isUnrated(change({ risk: 'high' }, { riskOverride: { level: 'high' } }))).toBe(false);
  });
});
