/**
 * Review v2 rules with no JSX: which choice merges, which change takes a
 * reply, the refusal text of a risk change, and how comments on outputs
 * become the reply's anchors.
 */
import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { anchorAt, sheetAnchorIn } from '../../files/viewer/comment-anchor';
import { commentAnchors, MAX_COMMENTS, type OutputComment } from './output-comments';
import { MOCK_ITEMS } from './mock-data';
import {
  askedAnchorLine,
  canReplyOn,
  changeChoices,
  isMergeChoice,
  mergeNeedsConfirm,
  riskRefusalKey,
} from './review-v2';
import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;
const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Change;
const change = (patch: Partial<Change> = {}, detail: Partial<Change['detail']> = {}): Change =>
  ({ ...base, sessionId: 's-1', status: 'needs_you', ...patch, detail: { ...base.detail, ...detail } }) as Change;

describe('choices', () => {
  test('"Merge", "Merge it" and "merge this change." run the real Merge; other labels do not', () => {
    for (const label of ['Merge', 'Merge it', 'merge this change.', ' Merge now! ']) expect(isMergeChoice(label)).toBe(true);
    for (const label of ['Merge the two sheets', 'Add a Gantt sheet', 'Do not merge']) expect(isMergeChoice(label)).toBe(false);
  });

  test('an open change offers at most three choices; a settled one none', () => {
    const options = [1, 2, 3, 4].map((n) => ({ label: `Option ${n}`, recommended: n === 1 }));
    expect(changeChoices(change({}, { options }))).toHaveLength(3);
    expect(changeChoices(change({ status: 'approved' }, { options }))).toEqual([]);
  });
});

test('a high or unrated change asks before it merges; low and medium merge at once with Undo', () => {
  const rated = { riskReasons: [] };
  expect(mergeNeedsConfirm(change({ risk: 'medium' }, rated))).toBe(false);
  expect(mergeNeedsConfirm(change({ risk: 'high' }, rated))).toBe(true);
  expect(mergeNeedsConfirm(change({ risk: 'low' }, rated))).toBe(false);
  expect(mergeNeedsConfirm(change({ risk: 'none' }, rated))).toBe(false);
  // Not rated yet: the server shows it as medium, but it may turn out high.
  expect(mergeNeedsConfirm(change({ risk: 'medium' }, { riskReasons: undefined, riskOverride: undefined }))).toBe(true);
});

test('a reply needs an origin session and a change that is still in review', () => {
  expect(canReplyOn(change())).toBe(true);
  expect(canReplyOn(change({ sessionId: undefined }))).toBe(false);
  expect(canReplyOn(change({ status: 'dismissed' }))).toBe(false);
});

test('each refusal reason of a risk change has its own sentence', () => {
  expect(riskRefusalKey('not_content')).toBe('riskRefused.notContent');
  expect(riskRefusalKey('high_reason')).toBe('riskRefused.highReason');
  expect(riskRefusalKey('not_rated')).toBe('riskRefused.notRated');
  expect(riskRefusalKey(undefined)).toBe('riskRefused.generic');
});

describe('comments on outputs become the reply anchors', () => {
  const comment = (id: string, path: string, anchor: OutputComment['anchor'], note: string): OutputComment => ({
    id,
    path,
    anchor,
    note,
    pin: null,
  });

  test('two notes on a sheet cell and a page are one Ask for changes with two anchors', () => {
    const anchors = commentAnchors([
      comment('c1', 'people/tasks.xlsx', { sheet: 'Week 1', cell: 'E5' }, '  Should the buddy own this?  '),
      comment('c2', 'people/plan.docx', { page: 2 }, 'Add a row for the check-in'),
      comment('c3', 'people/plan.docx', { page: 3 }, '   '),
    ]);
    expect(anchors).toEqual([
      { path: 'people/tasks.xlsx', sheet: 'Week 1', cell: 'E5', note: 'Should the buddy own this?' },
      { path: 'people/plan.docx', page: 2, note: 'Add a row for the check-in' },
    ]);
  });

  test('a reply carries at most 20 anchors and 500 characters a note', () => {
    const many = Array.from({ length: 25 }, (_, i) => comment(`c${i}`, 'a.md', { line: i + 1 }, 'x'.repeat(600)));
    const anchors = commentAnchors(many);
    expect(anchors).toHaveLength(MAX_COMMENTS);
    expect(anchors[0].note).toHaveLength(500);
  });

  test('a click is read as a page, a slide, a line or a sheet cell', () => {
    const win = new Window();
    const doc = win.document;
    doc.body.innerHTML = `
      <div data-pdf-viewer-page="4"><span id="pdf">x</span></div>
      <div data-docx-page-wrapper="true" data-index="1"><span id="docx">x</span></div>
      <section aria-roledescription="slide" aria-label="Slide 3"><span id="slide">x</span></section>
      <div id="grid"><div data-xlsx-active-sheet="Q1" data-xlsx-active-cell="B4"></div></div>
      <p id="none">x</p>`;
    const at = (id: string) => anchorAt(doc.getElementById(id) as unknown as Element, 0);
    expect(at('pdf')).toEqual({ page: 4 });
    expect(at('docx')).toEqual({ page: 2 });
    expect(at('slide')).toEqual({ slide: 3 });
    expect(at('none')).toEqual({});
    expect(sheetAnchorIn(doc.getElementById('grid') as unknown as Element)).toEqual({ sheet: 'Q1', cell: 'B4' });
  });
});

describe('the notes pinned on a request for changes', () => {
  const t = (key: string, values?: Record<string, string | number>) => `${key.replace('asked.', '')} ${values?.n ?? ''}`.trim();
  test('a cell reads as Sheet!Cell, a page, slide or line by its word, the file by its name only', () => {
    expect(askedAnchorLine({ path: 'data/onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'x' }, t)).toBe(
      'onboarding-tasks.xlsx · Onboarding Tasks!E5',
    );
    expect(askedAnchorLine({ path: 'onboarding-plan.docx', page: 2, note: 'x' }, t)).toBe('onboarding-plan.docx · page 2');
    expect(askedAnchorLine({ path: 'deck.pptx', slide: 4, note: 'x' }, t)).toBe('deck.pptx · slide 4');
    expect(askedAnchorLine({ path: 'src/a.ts', line: 8, note: 'x' }, t)).toBe('a.ts · line 8');
    expect(askedAnchorLine({ path: 'book.xlsx', sheet: 'Q1', note: 'x' }, t)).toBe('book.xlsx · Q1');
    expect(askedAnchorLine({ path: 'book.xlsx', cell: 'B4', note: 'x' }, t)).toBe('book.xlsx · B4');
    expect(askedAnchorLine({ path: 'notes.md', note: 'x' }, t)).toBe('notes.md');
  });
});
