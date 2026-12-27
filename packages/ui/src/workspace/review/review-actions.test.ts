import { describe, expect, test } from 'bun:test';
import { createTranslator, defaultUiMessages } from '../../i18n';
import { MOCK_ITEMS } from './mock-data';
import {
  BULK_VERBS,
  bulkResultMessage,
  bulkSelectable,
  bulkSupports,
  connectorCallId,
  crChangeRequestId,
  formatExpiresIn,
  isApprovalExpiredError,
  itemDeepLink,
} from './review-actions';
import type { ApprovalAction, ReviewItem } from './types';

describe('connectorCallId', () => {
  test('strips the call: prefix', () => {
    expect(connectorCallId('call:abc-123')).toBe('abc-123');
  });
  test('returns null for a non-exec id', () => {
    expect(connectorCallId('cr:abc-123')).toBeNull();
    expect(connectorCallId('rv-native-1')).toBeNull();
    expect(connectorCallId('')).toBeNull();
  });
});

describe('crChangeRequestId', () => {
  test('strips the cr: prefix', () => {
    expect(crChangeRequestId('cr:xyz-9')).toBe('xyz-9');
  });
  test('returns null for a non-cr id', () => {
    expect(crChangeRequestId('call:xyz-9')).toBeNull();
    expect(crChangeRequestId('rv-native-1')).toBeNull();
  });
});

describe('itemDeepLink', () => {
  test('builds the session route when both ids are present', () => {
    expect(itemDeepLink('proj-1', 'sess-1')).toBe('/workspaces/proj-1/sessions/sess-1');
  });
  test('is null without a session id (nothing to deep-link into)', () => {
    expect(itemDeepLink('proj-1', undefined)).toBeNull();
    expect(itemDeepLink('proj-1', null)).toBeNull();
    expect(itemDeepLink('proj-1', '')).toBeNull();
  });
  test('is null without a project id', () => {
    expect(itemDeepLink('', 'sess-1')).toBeNull();
  });
});

const approvalItem = (
  id: string,
  call: Partial<ApprovalAction> = {},
  extra: Partial<ReviewItem> = {},
): ReviewItem =>
  ({
    ...MOCK_ITEMS.find((i) => i.kind === 'approval')!,
    id,
    status: 'needs_you',
    expiresAt: undefined,
    detail: { actions: [{ ...call }] },
    ...extra,
  }) as ReviewItem;
const output = MOCK_ITEMS.find((i) => i.kind === 'output')!;
const all = () => true;

describe('bulkSupports: which bar verb acts on which row', () => {
  test('a connector approval takes Approve and Deny, never Dismiss', () => {
    const item = approvalItem('call:e1');
    expect(bulkSupports(item, 'approve', all)).toBe(true);
    expect(bulkSupports(item, 'deny', all)).toBe(true);
    expect(bulkSupports(item, 'dismiss', all)).toBe(false);
  });
  test('a native output takes Approve, Deny and Dismiss: the verdicts of its own dialog', () => {
    expect(bulkSupports(output, 'approve', all)).toBe(true);
    expect(bulkSupports(output, 'deny', all)).toBe(true);
    expect(bulkSupports(output, 'dismiss', all)).toBe(true);
  });

  test('a question takes Dismiss only: an answer needs its options', () => {
    const question = MOCK_ITEMS.find((i) => i.kind === 'decision')!;
    expect(bulkSupports(question, 'approve', all)).toBe(false);
    expect(bulkSupports(question, 'deny', all)).toBe(false);
    expect(bulkSupports(question, 'dismiss', all)).toBe(true);
  });
  test('an output with versions takes no verb: its verdict names the version on screen', () => {
    const versioned = { ...output, detail: { ...output.detail, work: { revision: 1, files: [], events: [] } } } as unknown as ReviewItem;
    expect(bulkSelectable(versioned, all)).toBe(false);
  });
  test('a change takes Dismiss, and Merge only when it is low risk and ready', () => {
    const cr = (risk: string, extra: Record<string, unknown> = {}, headRef = 'h') =>
      ({
        ...MOCK_ITEMS.find((i) => i.kind === 'change')!,
        id: 'cr:c1',
        status: 'needs_you',
        risk,
        detail: { ready: true, advanced: { headRef }, ...extra },
      }) as unknown as ReviewItem;
    const verbs = (item: ReviewItem) => BULK_VERBS.filter((verb) => bulkSupports(item, verb, all));
    expect(verbs(cr('low'))).toEqual(['merge', 'dismiss']);
    expect(verbs(cr('medium'))).toEqual(['dismiss']);
    expect(verbs(cr('low', { ready: false }))).toEqual(['dismiss']);
    // A person's suggestion is accepted from its own page.
    expect(verbs(cr('low', {}, 'held:person'))).toEqual([]);
  });
  test('an approval whose content the viewer cannot read takes Deny, not Approve', () => {
    for (const call of [{ previewAuthorized: false }, { reviewComplete: false }]) {
      const item = approvalItem('call:e2', call);
      expect(bulkSupports(item, 'approve', all)).toBe(false);
      expect(bulkSupports(item, 'deny', all)).toBe(true);
    }
    // Arguments in view: reviewable even when the server marks it incomplete.
    const shown = approvalItem('call:e3', { reviewComplete: false, rawArgsPreview: { to: 'x' } });
    expect(bulkSupports(shown, 'approve', all)).toBe(true);
  });
  test('an expired, undecidable or finished approval takes nothing', () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const expired = approvalItem('call:e4', {}, { expiresAt: '2026-10-20T11:59:00Z' });
    expect(bulkSupports(expired, 'approve', all, now)).toBe(false);
    expect(bulkSupports(expired, 'deny', all, now)).toBe(false);
    expect(bulkSelectable(approvalItem('call:e5', { canResolve: false }), all)).toBe(false);
    expect(bulkSelectable(approvalItem('call:e6', {}, { status: 'approved' }), all)).toBe(false);
  });
  test('a verdict the viewer may not give is not offered', () => {
    expect(bulkSelectable(approvalItem('call:e7'), () => false)).toBe(false);
    const approveOnly = (_: ReviewItem, verdict: string) => verdict === 'approve';
    expect(bulkSupports(approvalItem('call:e8'), 'deny', approveOnly)).toBe(false);
  });
});

describe('bulkResultMessage', () => {
  const t = createTranslator({
    locale: 'en',
    messages: defaultUiMessages,
    namespace: 'hardcodedUi.reviewBulk',
  });
  test('all ok', () => {
    expect(
      bulkResultMessage(t, 'approve', [
        { id: 'a', ok: true },
        { id: 'b', ok: true },
      ]),
    ).toBe('Approved 2');
  });
  test('ok plus skipped names each distinct reason once', () => {
    expect(
      bulkResultMessage(t, 'approve', [
        { id: 'a', ok: true },
        { id: 'b', ok: true },
        { id: 'c', ok: true },
        { id: 'd', ok: true },
        { id: 'e', ok: false, code: 'expired' },
      ]),
    ).toBe('Approved 4 · 1 skipped (expired)');
    expect(
      bulkResultMessage(t, 'deny', [
        { id: 'a', ok: false, code: 'expired' },
        { id: 'b', ok: false, code: 'already_resolved' },
        { id: 'c', ok: false, code: 'expired' },
      ]),
    ).toBe('3 skipped (expired, already decided)');
  });
  test('an unknown code reads as itself', () => {
    expect(bulkResultMessage(t, 'dismiss', [{ id: 'a', ok: false, code: 'new_code' }])).toBe(
      '1 skipped (new_code)',
    );
  });
});

describe('formatExpiresIn', () => {
  const now = Date.parse('2026-07-01T10:00:00.000Z');
  test('time left in the row idiom; soon under one hour', () => {
    expect(formatExpiresIn('2026-07-01T13:00:00.000Z', 'en', now)).toEqual({ time: '3h', soon: false });
    expect(formatExpiresIn('2026-07-01T10:59:00.000Z', 'en', now)).toEqual({ time: '59m', soon: true });
    expect(formatExpiresIn('2026-07-03T10:00:00.000Z', 'en', now)).toEqual({ time: '2d', soon: false });
    // Floored: 59.6 min is "59m", never "1h" beside the under-one-hour glyph.
    expect(formatExpiresIn(new Date(now + 59.6 * 60_000).toISOString(), 'en', now)).toEqual({
      time: '59m',
      soon: true,
    });
    expect(formatExpiresIn(new Date(now + 150 * 60_000).toISOString(), 'en', now)?.time).toBe('2h');
  });
  test('the last minute is "1m", never "now"', () => {
    expect(formatExpiresIn(new Date(now + 20_000).toISOString(), 'en', now)?.time).toBe('1m');
  });
  test('German names its units; soon is the same', () => {
    expect(formatExpiresIn('2026-07-01T13:00:00.000Z', 'de', now)).toEqual({ time: '3 Std.', soon: false });
    expect(formatExpiresIn('2026-07-01T10:59:00.000Z', 'de', now)).toEqual({ time: '59 Min.', soon: true });
    expect(formatExpiresIn('2026-07-03T10:00:00.000Z', 'de', now)).toEqual({ time: '2 Tg.', soon: false });
  });
  test('no expiry, an unparseable value, or a past time has no label', () => {
    expect(formatExpiresIn(undefined, 'en', now)).toBeNull();
    expect(formatExpiresIn('not a date', 'en', now)).toBeNull();
    expect(formatExpiresIn('2026-07-01T09:59:00.000Z', 'en', now)).toBeNull();
  });
});

describe('isApprovalExpiredError', () => {
  test('only the APPROVAL_EXPIRED code counts', () => {
    expect(isApprovalExpiredError(Object.assign(new Error('x'), { code: 'APPROVAL_EXPIRED' }))).toBe(true);
    expect(isApprovalExpiredError(new Error('x'))).toBe(false);
    expect(isApprovalExpiredError(null)).toBe(false);
  });
});
