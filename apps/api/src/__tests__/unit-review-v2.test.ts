/**
 * Review v2 server rules (C5–C10), pure functions only: reply validation and
 * the prompt header, dismiss reasons, risk override, and the review item fields.
 */
import { describe, expect, test } from 'bun:test';
import type { changeRequests } from '@kortix/db';
import { RISK_RULES_VERSION, type ChangeRiskReason, type StoredChangeRisk } from '../projects/change-request-risk';
import { anchorPlace, formatReplyPrompt, parseReplyInput, replyRecord, requestedChangeEntry } from '../projects/change-request-reply';
import { parseDismissInput } from '../projects/change-request-dismissal';
import { decideRiskOverride, parseRiskOverrideInput, validRiskOverride } from '../projects/change-request-risk-override';
import { changeRequestToReviewItem } from '../projects/review-adapters';

type ChangeRequestRow = typeof changeRequests.$inferSelect;
const HEAD = 'a'.repeat(40);

function risk(over: Partial<StoredChangeRisk> = {}): StoredChangeRisk {
  return {
    level: 'low',
    reasons: [],
    files_changed: 1,
    lines_changed: 4,
    ready: true,
    blocked: null,
    head_sha: HEAD,
    base_sha: 'b'.repeat(40),
    file_kinds: ['doc'],
    rules_version: RISK_RULES_VERSION,
    computed_at: '2026-12-02T09:00:00.000Z',
    ...over,
  };
}
const reason = (code: ChangeRiskReason['code']): ChangeRiskReason => ({ code, count: 1, paths: [] });

function cr(over: Partial<ChangeRequestRow> = {}): ChangeRequestRow {
  return {
    crId: 'cr-1',
    accountId: 'acc-1',
    projectId: 'proj-1',
    number: 12,
    title: 'Add the glossary',
    description: null,
    baseRef: 'main',
    headRef: 'session/glossary',
    status: 'open',
    headCommitSha: HEAD,
    baseCommitSha: 'b'.repeat(40),
    originSessionId: 'sess-1',
    createdBy: 'user-1',
    mergedAt: null,
    mergedBy: null,
    mergeCommitSha: null,
    closedAt: null,
    closedBy: null,
    metadata: { risk: risk() },
    createdAt: new Date('2026-12-02T08:00:00.000Z'),
    updatedAt: new Date('2026-12-02T08:00:00.000Z'),
    ...over,
  } as ChangeRequestRow;
}

describe('C5 reply: validation', () => {
  test('a minimal ask and a changes reply with anchors are accepted, trimmed', () => {
    const ask = parseReplyInput({ mode: 'ask', text: '  Why two tables?  ' });
    expect(ask).toEqual({ ok: true, input: { mode: 'ask', text: 'Why two tables?', anchors: [], clientMessageId: null } });
    const changes = parseReplyInput({
      mode: 'changes',
      text: 'Fix these',
      client_message_id: 'cm-1',
      anchors: [
        { path: 'report.pdf', page: 3, note: ' Wrong total ' },
        { path: 'data.xlsx', sheet: 'Q1', cell: 'b4', note: 'Use net' },
      ],
    });
    expect(changes.ok && changes.input.anchors).toEqual([
      { path: 'report.pdf', page: 3, note: 'Wrong total' },
      { path: 'data.xlsx', sheet: 'Q1', cell: 'B4', note: 'Use net' },
    ]);
    expect(changes.ok && changes.input.clientMessageId).toBe('cm-1');
  });

  test('every bad shape is refused with a sentence', () => {
    const bad = (body: Record<string, unknown>) => {
      const result = parseReplyInput(body);
      if (result.ok) throw new Error('expected a refusal');
      return result.error;
    };
    expect(bad({ mode: 'merge', text: 'x' })).toContain('mode');
    expect(bad({ mode: 'ask', text: '   ' })).toContain('text');
    expect(bad({ mode: 'ask', text: 'x'.repeat(4001) })).toContain('4000');
    expect(bad({ mode: 'ask', text: 'x', anchors: Array.from({ length: 21 }, () => ({ path: 'a.md', note: 'n' })) })).toContain('20');
    expect(bad({ mode: 'ask', text: 'x', anchors: [{ path: 'a.md' }] })).toContain('note');
    expect(bad({ mode: 'ask', text: 'x', anchors: [{ path: 'a.md', note: 'n'.repeat(501) }] })).toContain('500');
    expect(bad({ mode: 'ask', text: 'x', anchors: [{ path: 'a.md', note: 'n', page: 0 }] })).toContain('page');
    expect(bad({ mode: 'ask', text: 'x', anchors: [{ path: 'a.xlsx', note: 'n', cell: 'B-4' }] })).toContain('cell');
    expect(bad({ mode: 'ask', text: 'x', client_message_id: 'c'.repeat(129) })).toContain('client_message_id');
  });
});

describe('C5 reply: the prompt the agent reads', () => {
  test('header names the change, head and mode, then the anchors, then the text', () => {
    const text = formatReplyPrompt(
      { number: 12, title: 'Add the glossary', headCommitSha: HEAD },
      { mode: 'changes', text: 'Please shorten it.', anchors: [{ path: 'docs/glossary.md', line: 8, note: 'Typo' }] },
    );
    expect(text.split('\n')).toEqual([
      `[Review] Reply on change request #12 ("Add the glossary"), head ${HEAD.slice(0, 12)}.`,
      'Mode: changes requested. Revise the change on its branch and push again; the change request updates by itself. Reply here with what you changed.',
      '',
      'Notes on the outputs:',
      '- docs/glossary.md, line 8: Typo',
      '',
      'Please shorten it.',
    ]);
  });

  test('an ask without anchors has no list; an unknown head says so', () => {
    const text = formatReplyPrompt({ number: 3, title: 'T', headCommitSha: null }, { mode: 'ask', text: 'Why?', anchors: [] });
    expect(text).toContain('head unknown');
    expect(text).toContain('Mode: question.');
    expect(text).not.toContain('Notes on the outputs');
  });

  test('anchorPlace lists page, slide, sheet, cell and line in order', () => {
    expect(anchorPlace({ path: 'deck.pptx', slide: 2, note: 'n' })).toBe('deck.pptx, slide 2');
    expect(anchorPlace({ path: 'a.xlsx', sheet: 'Q1', cell: 'B4', note: 'n' })).toBe('a.xlsx, sheet Q1, cell B4');
  });
});

describe('C7 dismiss reasons', () => {
  test('reason and note are optional; an unknown reason and a long note are refused', () => {
    expect(parseDismissInput({})).toEqual({ ok: true, reason: null, note: null });
    expect(parseDismissInput({ reason: 'duplicate', note: ' same as #3 ' })).toEqual({ ok: true, reason: 'duplicate', note: 'same as #3' });
    expect(parseDismissInput({ reason: 'bored' }).ok).toBe(false);
    expect(parseDismissInput({ note: 'n'.repeat(501) }).ok).toBe(false);
  });

});

describe('C9 risk override', () => {
  test('input: level is required, note up to 500', () => {
    expect(parseRiskOverrideInput({ level: 'high', note: ' why ' })).toEqual({ ok: true, level: 'high', note: 'why' });
    expect(parseRiskOverrideInput({ level: 'none' }).ok).toBe(false);
    expect(parseRiskOverrideInput({ level: 'low', note: 'n'.repeat(501) }).ok).toBe(false);
  });

  test('raising is always allowed, even with a secret or before a rating', () => {
    expect(decideRiskOverride({ risk: risk({ level: 'high', reasons: [reason('secret_found')] }) }, HEAD, 'high')).toMatchObject({ ok: true, direction: 'same' });
    expect(decideRiskOverride({ risk: risk() }, HEAD, 'high')).toMatchObject({ ok: true, direction: 'raise' });
    expect(decideRiskOverride({}, HEAD, 'high')).toMatchObject({ ok: true, direction: 'raise' });
  });

  test('lowering: allowed for content only (incl. large or deletions), refused for code, high reasons, no rating', () => {
    expect(decideRiskOverride({ risk: risk({ level: 'medium', reasons: [reason('large'), reason('deletes_files')] }) }, HEAD, 'low')).toMatchObject({
      ok: true,
      direction: 'lower',
    });
    expect(decideRiskOverride({ risk: risk({ level: 'medium', reasons: [reason('runs_code')] }) }, HEAD, 'low')).toMatchObject({
      ok: false,
      reason: 'not_content',
      codes: ['runs_code'],
    });
    expect(decideRiskOverride({ risk: risk({ level: 'high', reasons: [reason('governed_manifest'), reason('config')] }) }, HEAD, 'medium')).toMatchObject({
      ok: false,
      reason: 'high_reason',
      codes: ['governed_manifest'],
    });
    // Rated for another head: not rated for this one.
    expect(decideRiskOverride({ risk: risk({ level: 'medium', reasons: [reason('large')], head_sha: 'c'.repeat(40) }) }, HEAD, 'low')).toMatchObject({
      ok: false,
      reason: 'not_rated',
    });
  });

  test('a stored override holds only for its head', () => {
    const meta = { risk_override: { level: 'high', by: 'user-1', by_name: 'Sam', at: '2026-12-02T10:00:00Z', note: null, head_sha: HEAD } };
    expect(validRiskOverride(meta, HEAD)?.level).toBe('high');
    expect(validRiskOverride(meta, 'c'.repeat(40))).toBeNull();
    expect(validRiskOverride({ risk_override: { level: 'extreme', by: 'u', at: 'x', head_sha: HEAD } }, HEAD)).toBeNull();
  });

  test('the review item shows the override until the head moves', () => {
    const meta = { risk: risk(), risk_override: { level: 'high', by: 'user-1', by_name: 'Sam', at: '2026-12-02T10:00:00Z', note: 'payroll', head_sha: HEAD } };
    const item = changeRequestToReviewItem(cr({ metadata: meta }));
    expect(item.risk).toBe('high');
    expect(item.detail).toMatchObject({ risk_override: { level: 'high', by_name: 'Sam', note: 'payroll' }, computed_risk: 'low' });
    const moved = changeRequestToReviewItem(cr({ metadata: meta, headCommitSha: 'c'.repeat(40) }));
    expect(moved.risk).toBe('low');
    expect((moved.detail as Record<string, unknown>).risk_override).toBeUndefined();
  });

  test('the review item names the kinds of file the change leaves, and why it cannot merge', () => {
    const meta = { risk: risk({ file_kinds: ['pdf', 'sheet'], ready: false, blocked: { code: 'conflict', count: 2 } }) };
    const item = changeRequestToReviewItem(cr({ metadata: meta }));
    expect(item.detail).toMatchObject({ file_kinds: ['pdf', 'sheet'], blocked: { code: 'conflict', count: 2 } });
  });
});

describe('C5 reply: the record', () => {
  test('a reply records the head it was sent on', () => {
    expect(replyRecord({ headCommitSha: HEAD }, 'user-1', { mode: 'changes', text: 'Shorter', anchors: [] }, '2026-12-02T10:00:00Z')).toEqual({
      at: '2026-12-02T10:00:00Z', by: 'user-1', mode: 'changes', chars: 7, anchors: [], head_sha: HEAD,
    });
  });

  test('a reply keeps its pinned notes, and the request it records carries them', () => {
    const anchors = [
      { path: 'onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'Wrong date' },
      { path: 'onboarding-plan.docx', page: 2, note: 'Shorter' },
    ];
    expect(replyRecord({ headCommitSha: HEAD }, 'user-1', { mode: 'changes', text: 'Fix', anchors }, '2026-12-02T10:00:00Z').anchors).toEqual(anchors);
    expect(requestedChangeEntry('user-1', { text: 'Fix', anchors }, '2026-12-02T10:00:00Z')).toEqual({
      text: 'Fix', by: 'user-1', at: '2026-12-02T10:00:00Z', anchors,
    });
    expect(requestedChangeEntry('user-1', { text: 'Fix', anchors: [] }, '2026-12-02T10:00:00Z')).toEqual({
      text: 'Fix', by: 'user-1', at: '2026-12-02T10:00:00Z',
    });
  });

  test('the review item carries the pinned notes of a request; an old request has none', () => {
    const anchors = [{ path: 'onboarding-plan.docx', page: 2, note: 'Shorter' }];
    const item = changeRequestToReviewItem(cr({
      metadata: {
        requested_changes: [
          { text: 'Old ask', by: 'user-1', at: '2026-12-01T10:00:00Z' },
          { text: 'Fix', by: 'user-1', at: '2026-12-02T10:00:00Z', anchors },
        ],
      },
    }));
    expect((item.detail as Record<string, unknown>).requested_changes).toEqual([
      { text: 'Old ask', by: 'user-1', at: '2026-12-01T10:00:00Z' },
      { text: 'Fix', by: 'user-1', at: '2026-12-02T10:00:00Z', anchors },
    ]);
  });
});

describe('review item: options, replies, dismissal', () => {
  test('options keep their order and say which is recommended', () => {
    const item = changeRequestToReviewItem(cr({ metadata: { outcome: { options: [{ label: 'Merge it', recommended: true }, { label: 'Shorter title' }, { bad: 1 }] } } }));
    expect((item.detail as Record<string, unknown>).options).toEqual([
      { label: 'Merge it', recommended: true },
      { label: 'Shorter title', recommended: false },
    ]);
  });

  test('replies show; the dismissal shows on a closed change only', () => {
    const metadata = {
      replies: [{ at: '2026-12-02T10:00:00Z', by: 'user-1', mode: 'changes', chars: 9 }],
      dismissal: { reason: 'agent_could_merge', note: null, by: 'user-1', at: '2026-12-02T11:00:00Z' },
    };
    const open = changeRequestToReviewItem(cr({ metadata })).detail as Record<string, unknown>;
    expect(open.replies).toEqual([{ at: '2026-12-02T10:00:00Z', by: 'user-1', mode: 'changes' }]);
    expect(open.dismissal).toBeUndefined();
    const closed = changeRequestToReviewItem(cr({ metadata, status: 'closed' })).detail as Record<string, unknown>;
    expect(closed.dismissal).toEqual({ reason: 'agent_could_merge', note: null, by: 'user-1', at: '2026-12-02T11:00:00Z' });
  });
});
