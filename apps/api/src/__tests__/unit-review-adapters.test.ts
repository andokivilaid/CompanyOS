/**
 * Review Center adapters — Change Requests folded into the inbox read model.
 */
import { describe, expect, test } from 'bun:test';
import type { changeRequests, connectorCalls } from '@kortix/db';
import {
  CR_ID_PREFIX,
  CALL_ID_PREFIX,
  adapterSourceForId,
  changeRequestToReviewItem,
  connectorCallToReviewItem,
  isAdaptedId,
} from '../projects/review-adapters';

type ChangeRequestRow = typeof changeRequests.$inferSelect;
type ConnectorCallRow = typeof connectorCalls.$inferSelect;

const baseCr: ChangeRequestRow = {
  crId: 'cr-1',
  accountId: 'acc-1',
  projectId: 'proj-1',
  number: 7,
  title: 'Refresh the pricing page',
  description: 'Updated copy',
  baseRef: 'main',
  headRef: 'session/pricing',
  status: 'open',
  headCommitSha: 'abc123',
  baseCommitSha: 'def456',
  originSessionId: 'sess-1',
  createdBy: 'user-1',
  mergedAt: null,
  mergedBy: null,
  mergeCommitSha: null,
  revertedAt: null,
  revertedBy: null,
  revertCommitSha: null,
  revertPendingCommitSha: null,
  revertPendingCommitShas: null,
  closedAt: null,
  closedBy: null,
  metadata: {},
  createdAt: new Date('2026-06-30T10:00:00.000Z'),
  updatedAt: new Date('2026-06-30T10:00:00.000Z'),
};

describe('adapterSourceForId / isAdaptedId', () => {
  test('recognizes the cr: and call: prefixes; native ids are not adapted', () => {
    expect(adapterSourceForId('cr:abc')).toBe('cr');
    expect(adapterSourceForId('call:abc')).toBe('call');
    expect(adapterSourceForId('rv-native')).toBeNull();
    expect(isAdaptedId('cr:abc')).toBe(true);
    expect(isAdaptedId('call:abc')).toBe(true);
    expect(isAdaptedId('rv-native')).toBe(false);
  });
});

const baseCall: ConnectorCallRow = {
  executionId: 'ex-1',
  accountId: 'acc-1',
  projectId: 'proj-1',
  connectorId: 'conn-1',
  connectionId: null,
  actionPath: 'gmail.messages.send',
  actingUserId: 'user-1',
  sessionId: null,
  status: 'pending_approval',
  risk: 'destructive',
  requestDigest: 'sha-abc',
  resultSummary: null,
  approvedBy: null,
  createdAt: new Date('2026-06-30T09:00:00.000Z'),
  resolvedAt: null,
  expiresAt: null,
};

describe('connectorCallToReviewItem', () => {
  test('names the connector by its display name when the row has one', () => {
    const named = connectorCallToReviewItem({ ...baseCall, connectorName: 'GitHub' }, { canResolve: true });
    expect((named.detail as Record<string, unknown>).connector_name).toBe('GitHub');
    const unnamed = connectorCallToReviewItem(baseCall, { canResolve: true });
    expect('connector_name' in (unnamed.detail as Record<string, unknown>)).toBe(false);
  });

  test('a pending connector call the caller may resolve maps to a needs_you approval item', () => {
    const item = connectorCallToReviewItem(baseCall, { canResolve: true });
    expect(item.review_item_id).toBe(`${CALL_ID_PREFIX}ex-1`);
    expect(item.kind).toBe('approval');
    expect(item.status).toBe('needs_you');
    expect(item.can_resolve).toBe(true);
    expect(item.title).toBe('Approve: gmail.messages.send');
    expect(item.detail).toMatchObject({
      execution_id: 'ex-1',
      action_path: 'gmail.messages.send',
    });
  });

  test('maps connector risk → review risk (read/write/destructive → low/medium/high)', () => {
    expect(connectorCallToReviewItem({ ...baseCall, risk: 'read' }).risk).toBe('low');
    expect(connectorCallToReviewItem({ ...baseCall, risk: 'write' }).risk).toBe('medium');
    expect(connectorCallToReviewItem({ ...baseCall, risk: 'destructive' }).risk).toBe('high');
    expect(connectorCallToReviewItem({ ...baseCall, risk: null }).risk).toBe('medium');
  });

  test('carries the complete redacted parameter preview into Review Center', () => {
    const argsPreview = {
      to: ['reviewer@example.com'],
      subject: 'Approval contract',
      body: 'The approver must see this body before deciding.',
      access_token: '[redacted]',
    };
    const item = connectorCallToReviewItem(
      {
        ...baseCall,
        resultSummary: {
          args_preview: argsPreview,
          args_preview_complete: true,
        },
      },
      { canResolve: true },
    );

    expect(item.detail).toMatchObject({
      args_preview: argsPreview,
      args_preview_complete: true,
      args_preview_authorized: true,
    });
  });

  test('withholds sensitive parameters when the caller lacks approval authority', () => {
    const item = connectorCallToReviewItem({
      ...baseCall,
      resultSummary: {
        args_preview: { to: ['private@example.com'], body: 'private body' },
        args_preview_complete: true,
      },
    });

    expect(item.detail).not.toHaveProperty('args_preview');
    expect(item.detail).toMatchObject({
      args_preview_complete: false,
      args_preview_authorized: false,
    });
  });

  test('loaded provider content follows the args gate', () => {
    const resultSummary = {
      args_preview: { draft_id: 'r-1' },
      resolved_preview: { to: ['buyer@example.test'], body: 'Hello' },
      resolved_digest: 'd'.repeat(64),
    };
    const resolver = connectorCallToReviewItem({ ...baseCall, resultSummary }, { canResolve: true });
    expect(resolver.detail).toMatchObject({ resolved_preview: resultSummary.resolved_preview });
    expect(resolver.detail).not.toHaveProperty('resolved_digest');
    const other = connectorCallToReviewItem({ ...baseCall, resultSummary });
    expect(other.detail).not.toHaveProperty('resolved_preview');

    const failed = connectorCallToReviewItem(
      { ...baseCall, resultSummary: { args_preview: { draft_id: 'r-1' }, resolved_error: 'unavailable' } },
      { canResolve: true },
    );
    expect(failed.detail).toMatchObject({ resolved_error: 'unavailable' });
    expect(connectorCallToReviewItem({ ...baseCall, resultSummary: { resolved_error: 'unavailable' } }).detail).not.toHaveProperty(
      'resolved_error',
    );
  });

  test('a caller who may not resolve the call reads it as waiting, not needs_you (KRTX-1724)', () => {
    const item = connectorCallToReviewItem(baseCall);
    expect(item.status).toBe('waiting');
    expect(item.can_resolve).toBe(false);
    expect(item.resolvers).toBeNull();
  });

  test('the item names who decides the call', () => {
    expect(
      connectorCallToReviewItem(baseCall, { canResolve: false, resolvers: 'managers' }).resolvers,
    ).toBe('managers');
  });
});

describe('changeRequestToReviewItem', () => {
  test('the summary is the agent\'s own, else the first sentence of the description, else how many files change', () => {
    const risk = { level: 'low', files_changed: 3 };
    const summary = (over: Partial<typeof baseCr>) => changeRequestToReviewItem({ ...baseCr, ...over } as typeof baseCr).summary;
    const description = '## What\n\n```sh\nrun\n```\n- **Adds** a [price table](https://example.test) to `pricing`\n\nMore.';
    expect(summary({ description, metadata: { outcome: { summary: 'The page shows the yearly price' } } })).toBe('The page shows the yearly price');
    expect(summary({ description, metadata: {} })).toBe('Adds a price table to pricing');
    expect(summary({ description: 'x'.repeat(400), metadata: {} })).toHaveLength(300);
    expect(summary({ description: '', metadata: { risk } })).toMatch(/^(Changes 3 files|A change to this workspace)$/);
    expect(summary({ description: '# Title only', metadata: {} })).toBe('A change to this workspace');
  });

  test('an open CR maps to a needs_you change item with a namespaced id', () => {
    const item = changeRequestToReviewItem(baseCr);
    expect(item.review_item_id).toBe(`${CR_ID_PREFIX}cr-1`);
    expect(item.kind).toBe('change');
    expect(item.status).toBe('needs_you');
    expect(item.title).toBe('Refresh the pricing page');
    // Plain words: the branch names are in `detail`.
    expect(item.summary).not.toContain('→');
    expect(item.detail).toMatchObject({
      cr_id: 'cr-1',
      number: 7,
      base_ref: 'main',
    });
    expect(item.acted_at).toBeNull();
    expect(item.created_at).toBe('2026-06-30T10:00:00.000Z');
  });

  test('a merged CR maps to approved with the merge actor + time', () => {
    const item = changeRequestToReviewItem({
      ...baseCr,
      status: 'merged',
      mergedBy: 'user-2',
      mergedAt: new Date('2026-06-30T12:00:00.000Z'),
    });
    expect(item.status).toBe('approved');
    expect(item.acted_by).toBe('user-2');
    expect(item.acted_at).toBe('2026-06-30T12:00:00.000Z');
  });

  test('a closed CR maps to rejected', () => {
    const item = changeRequestToReviewItem({
      ...baseCr,
      status: 'closed',
      closedBy: 'user-3',
    });
    expect(item.status).toBe('rejected');
    expect(item.acted_by).toBe('user-3');
  });

  test('an open CR with requested changes surfaces them but stays reviewable', () => {
    const item = changeRequestToReviewItem({
      ...baseCr,
      metadata: {
        requested_changes: [
          {
            text: 'Fix the first one',
            by: 'user-9',
            at: '2026-06-30T11:00:00.000Z',
          },
          {
            text: 'Capitalize each word',
            by: 'user-9',
            at: '2026-06-30T12:00:00.000Z',
          },
        ],
      },
    });
    // Open stays needs_you so you can always read the diff + ship (never stuck).
    expect(item.status).toBe('needs_you');
    // Top-level feedback reflects the latest note; detail carries the full log.
    expect(item.feedback).toBe('Capitalize each word');
    expect(item.detail).toMatchObject({
      requested_changes: [{ text: 'Fix the first one' }, { text: 'Capitalize each word' }],
    });
  });

  test('the agent outcome maps into the detail', () => {
    const item = changeRequestToReviewItem({
      ...baseCr,
      metadata: {
        outcome: {
          summary: 'The pricing page shows the yearly price',
          changed: ['Pricing table', ''],
          checked: ['Opened the page at 375 px'],
          preview_url: 'https://preview.example.test/pricing',
        },
      },
    });
    expect(item.detail).toMatchObject({
      outcome_summary: 'The pricing page shows the yearly price',
      what_changed: ['Pricing table'],
      checked: ['Opened the page at 375 px'],
      preview_url: 'https://preview.example.test/pricing',
    });
  });

  test('a CR with no outcome or undo adds none of those keys', () => {
    const detail = changeRequestToReviewItem(baseCr).detail as Record<string, unknown>;
    for (const key of ['outcome_summary', 'what_changed', 'checked', 'preview_url', 'reverted_at']) {
      expect(key in detail).toBe(false);
    }
  });

  test('a malformed outcome is ignored, not thrown', () => {
    const detail = changeRequestToReviewItem({
      ...baseCr,
      metadata: { outcome: { summary: 42, changed: 'not a list', preview_url: '' } },
    }).detail as Record<string, unknown>;
    expect('outcome_summary' in detail).toBe(false);
    expect('what_changed' in detail).toBe(false);
    expect('preview_url' in detail).toBe(false);
  });

  test('a stored preview_url that is not http or https is dropped', () => {
    for (const preview_url of ['javascript:alert(1)', 'ftp://files.example.test/a', 'not a url']) {
      const detail = changeRequestToReviewItem({ ...baseCr, metadata: { outcome: { preview_url } } }).detail as Record<string, unknown>;
      expect('preview_url' in detail).toBe(false);
    }
  });

  test('only a completed automatic merge carries its agent into Done', () => {
    const record = { agent: 'editor', status: 'merged', checked_at: '2026-06-30T12:00:00.000Z' };
    const merged = { ...baseCr, status: 'merged' as const, metadata: { auto_merge: record } };
    expect(changeRequestToReviewItem(merged).detail).toMatchObject({ merge_mode: 'auto', auto_merge: record });
    const manual = { ...merged, metadata: { auto_merge: { ...record, status: 'held' } } };
    expect(changeRequestToReviewItem(manual).detail).not.toHaveProperty('merge_mode');
    expect(changeRequestToReviewItem({ ...merged, status: 'open' }).detail).not.toHaveProperty('auto_merge');
  });

  test('a reverted merge shows reverted_at from the revert columns', () => {
    const merged = { ...baseCr, status: 'merged' as const, mergedAt: new Date('2026-06-30T12:00:00.000Z') };
    const reverted = changeRequestToReviewItem({
      ...merged,
      revertedAt: new Date('2026-06-30T13:00:00.000Z'),
      revertedBy: 'user-2',
      revertCommitSha: 'a'.repeat(40),
    });
    expect(reverted.detail).toMatchObject({ reverted_at: '2026-06-30T13:00:00.000Z' });
    expect('reverted_at' in (changeRequestToReviewItem(merged).detail as Record<string, unknown>)).toBe(false);
  });

});
