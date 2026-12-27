import { describe, expect, test } from 'bun:test';

import type { ApiReviewItem } from './review';
import {
  countReviewItemsBySegment,
  humanizeReviewActionPath,
  mapApiReviewItem,
  reviewItemTarget,
  reviewSegmentForStatus,
  reviewVerdictForStatus,
  type ReviewItem,
} from './review-items';

const changeDetailOf = (item: ReviewItem) =>
  (item as Extract<ReviewItem, { kind: 'change' }>).detail;
const approvalDetailOf = (item: ReviewItem) =>
  (item as Extract<ReviewItem, { kind: 'approval' }>).detail;

const row: ApiReviewItem = {
  review_item_id: 'rv-1',
  account_id: 'acc-1',
  project_id: 'proj-1',
  origin_session_id: null,
  kind: 'output',
  status: 'needs_you',
  risk: 'low',
  source: 'agent',
  title: 'Review the landing page',
  summary: 'Built from the brief',
  detail: { artifactKind: 'page', artifactLabel: 'Landing page', note: 'Look before publish' },
  agent: 'Growth agent',
  created_by: 'user-1',
  acted_by: null,
  acted_at: null,
  feedback: null,
  metadata: {},
  created_at: '2026-06-30T10:00:00.000Z',
  updated_at: '2026-06-30T10:00:00.000Z',
};

describe('mapApiReviewItem', () => {
  test('maps the envelope and normalizes the detail', () => {
    const item = mapApiReviewItem(row);
    expect(item).toMatchObject({
      id: 'rv-1',
      kind: 'output',
      status: 'needs_you',
      risk: 'low',
      source: 'agent',
      title: 'Review the landing page',
      summary: 'Built from the brief',
      agent: 'Growth agent',
      createdAt: '2026-06-30T10:00:00.000Z',
    });
    expect(item.sessionId).toBeUndefined();
    expect(item.detail).toEqual({
      artifactKind: 'page',
      artifactLabel: 'Landing page',
      previewUrl: undefined,
      preview: undefined,
      files: undefined,
      note: 'Look before publish',
    });
  });

  test('falls back to a generic agent label when the row has none', () => {
    expect(mapApiReviewItem({ ...row, agent: '' }).agent).toBe('Agent');
  });

  test('normalizes a thin Change Request detail into a complete change detail', () => {
    const item = mapApiReviewItem({
      ...row,
      review_item_id: 'cr:42',
      kind: 'change',
      summary: 'Change request #2: 7c1e… → main',
      detail: {
        cr_id: '42',
        number: 2,
        base_ref: 'main',
        head_ref: '7c1e0b8a',
        description: 'Adds the pricing page\n\n  Fixes the footer  ',
      },
    });
    expect(item.summary).toBe('#2 → main');
    const detail = changeDetailOf(item);
    expect(detail.crId).toBe('42');
    expect(detail.number).toBe(2);
    expect(detail.whatChanged).toEqual(['Adds the pricing page', 'Fixes the footer']);
    expect(detail.verification).toEqual([]);
    expect(detail.requestedChanges).toEqual([]);
    expect(detail.advanced).toMatchObject({
      headRef: '7c1e0b8a',
      baseRef: 'main',
      additions: 0,
      deletions: 0,
      files: [],
      mergeMode: 'merge',
    });
  });

  test('carries the server risk rating of a change request', () => {
    const detail = changeDetailOf(
      mapApiReviewItem({
        ...row,
        review_item_id: 'cr:43',
        kind: 'change',
        risk: 'medium',
        detail: {
          cr_id: '43',
          risk_reasons: [{ code: 'runs_code', count: 3, paths: ['src/a.ts'] }],
          ready: false,
          blocked: { code: 'conflict', count: 2 },
          files_changed: 4,
          lines_changed: 79,
          file_kinds: ['pdf', 'code', 'bogus'],
        },
      }),
    );
    // Known kinds only: a value the server may add later is dropped, not guessed.
    expect(detail.fileKinds).toEqual(['pdf', 'code']);
    expect(detail.riskReasons).toEqual([{ code: 'runs_code', count: 3, paths: ['src/a.ts'] }]);
    expect(detail.ready).toBe(false);
    expect(detail.blocked).toEqual({ code: 'conflict', count: 2 });
    expect(detail.filesChanged).toBe(4);
    expect(detail.linesChanged).toBe(79);
  });

  test('carries the outcome the agent reported and prefers what_changed', () => {
    const detail = changeDetailOf(
      mapApiReviewItem({
        ...row,
        review_item_id: 'cr:45',
        kind: 'change',
        detail: {
          cr_id: '45',
          description: 'Old free-form text',
          outcome_summary: 'Pricing page offers yearly billing',
          what_changed: ['Adds a yearly toggle', 'Shows the saving'],
          checked: ['Page builds'],
          preview_url: 'https://preview.example.test/pricing',
        },
      }),
    );
    expect(detail.outcomeSummary).toBe('Pricing page offers yearly billing');
    expect(detail.whatChanged).toEqual(['Adds a yearly toggle', 'Shows the saving']);
    expect(detail.checked).toEqual(['Page builds']);
    expect(detail.previewUrl).toBe('https://preview.example.test/pricing');
  });

  test('carries the revert of a merged change', () => {
    const detail = changeDetailOf(
      mapApiReviewItem({
        ...row,
        review_item_id: 'cr:46',
        kind: 'change',
        status: 'done',
        detail: {
          cr_id: '46',
          merge_mode: 'auto',
          auto_merge: { agent: 'Verifier', status: 'merged' },
          reverted_at: '2026-12-01T10:00:00.000Z',
        },
      }),
    );
    expect(detail.mergeMode).toBe('auto');
    expect(detail.autoMergeAgent).toBe('Verifier');
    expect(detail.revertedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  test('carries review v2 facts: choices, risk override, replies, dismissal', () => {
    const detail = changeDetailOf(
      mapApiReviewItem({
        ...row,
        review_item_id: 'cr:48',
        kind: 'change',
        risk: 'high',
        detail: {
          cr_id: '48',
          options: [{ label: 'Merge it', recommended: true }, { label: 'Shorter title', recommended: false }, { bad: 1 }],
          risk_override: { level: 'high', by: 'user-2', by_name: 'Sam', at: '2026-12-02T10:00:00.000Z', note: 'payroll' },
          computed_risk: 'low',
          replies: [{ at: '2026-12-02T09:00:00.000Z', by: 'user-2', mode: 'changes' }],
          dismissal: { reason: 'duplicate', note: null, by: 'user-2', at: '2026-12-02T11:00:00.000Z' },
        },
      }),
    );
    expect(detail.options).toEqual([
      { label: 'Merge it', recommended: true },
      { label: 'Shorter title', recommended: false },
    ]);
    expect(detail.riskOverride).toEqual({ level: 'high', byName: 'Sam', at: '2026-12-02T10:00:00.000Z', note: 'payroll', computedRisk: 'low' });
    expect(detail.replies).toEqual([{ at: '2026-12-02T09:00:00.000Z', mode: 'changes' }]);
    expect(detail.dismissal).toEqual({ reason: 'duplicate', at: '2026-12-02T11:00:00.000Z' });
  });

  test('a requested change carries its pinned notes; an old one has none', () => {
    const detail = changeDetailOf(
      mapApiReviewItem({
        ...row,
        review_item_id: 'cr:50',
        kind: 'change',
        detail: {
          cr_id: '50',
          requested_changes: [
            { text: 'Old ask', by: 'user-2', at: '2026-12-01T09:00:00.000Z' },
            {
              text: 'Fix the dates',
              by: 'user-2',
              at: '2026-12-02T09:00:00.000Z',
              anchors: [
                { path: 'onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'Wrong date' },
                { path: 'onboarding-plan.docx', page: 2, note: 'Shorter' },
                { path: '', note: 'no path' },
                { path: 'a.md', page: 'x', note: 'bad page' },
                'junk',
              ],
            },
          ],
        },
      }),
    );
    expect(detail.requestedChanges).toEqual([
      { text: 'Old ask', by: 'user-2', at: '2026-12-01T09:00:00.000Z' },
      {
        text: 'Fix the dates',
        by: 'user-2',
        at: '2026-12-02T09:00:00.000Z',
        anchors: [
          { path: 'onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'Wrong date' },
          { path: 'onboarding-plan.docx', page: 2, note: 'Shorter' },
          { path: 'a.md', note: 'bad page' },
        ],
      },
    ]);
  });

  test('a change without review v2 facts leaves them undefined', () => {
    const detail = changeDetailOf(mapApiReviewItem({ ...row, kind: 'change', detail: { cr_id: '49' } }));
    expect(detail.options).toBeUndefined();
    expect(detail.riskOverride).toBeUndefined();
    expect(detail.replies).toBeUndefined();
    expect(detail.dismissal).toBeUndefined();
  });

  test('a change without outcome or undo facts leaves them undefined', () => {
    const detail = changeDetailOf(mapApiReviewItem({ ...row, kind: 'change', detail: { cr_id: '47' } }));
    expect(detail.outcomeSummary).toBeUndefined();
    expect(detail.checked).toBeUndefined();
    expect(detail.revertedAt).toBeUndefined();
  });

  test('a change not yet rated has no risk facts', () => {
    const detail = changeDetailOf(mapApiReviewItem({ ...row, kind: 'change', detail: { cr_id: '44' } }));
    expect(detail.riskReasons).toBeUndefined();
    expect(detail.ready).toBeUndefined();
  });

  test('a change with an empty detail still yields safe arrays and uses the summary', () => {
    const detail = changeDetailOf(mapApiReviewItem({ ...row, kind: 'change', detail: {} }));
    expect(detail.whatChanged).toEqual(['Built from the brief']);
    expect(detail.advanced.files).toEqual([]);
  });

  test('normalizes a thin connector approval into one humanized action', () => {
    const item = mapApiReviewItem({
      ...row,
      review_item_id: 'call:exec-9',
      kind: 'approval',
      risk: 'high',
      title: 'Approve: gmail.send_email',
      detail: {
        execution_id: 'exec-9',
        action_path: 'gmail.send_email',
        args_preview: { to: 'a@b.co', token: '[redacted]', cc: ['x', 'y'] },
        args_preview_complete: true,
      },
    });
    expect(item.title).toBe('(Gmail) Send Email');
    const [action] = approvalDetailOf(item).actions;
    expect(approvalDetailOf(item).actions).toHaveLength(1);
    expect(action).toMatchObject({
      id: 'exec-9',
      title: '(Gmail) Send Email',
      connector: 'gmail',
      action: 'send_email',
      risk: 'high',
      actionPath: 'gmail.send_email',
      reviewComplete: true,
      previewAuthorized: true,
    });
    expect(action.argsPreview).toEqual([
      { key: 'to', value: 'a@b.co' },
      { key: 'token', value: 'Hidden credential' },
      { key: 'cc', value: JSON.stringify(['x', 'y'], null, 2) },
    ]);
  });

  test("an adapted connector call carries the agent's approval context", () => {
    const item = mapApiReviewItem({
      ...row,
      kind: 'approval',
      detail: {
        execution_id: 'e',
        action_path: 'gmail.send_draft',
        args_preview: { draft_id: 'd1' },
        approval_context: 'Sends the reply to a@b.co',
      },
    });
    expect(approvalDetailOf(item).actions[0].approvalContext).toBe('Sends the reply to a@b.co');
  });

  test('an adapted connector call carries the content Kortix loaded from the provider', () => {
    const detail = { execution_id: 'e', action_path: 'gmail.send_draft', args_preview: { draft_id: 'd1' } };
    const loaded = mapApiReviewItem({
      ...row,
      kind: 'approval',
      detail: { ...detail, resolved_preview: { to: ['a@b.co'], body: 'Hi' } },
    });
    expect(approvalDetailOf(loaded).actions[0]).toMatchObject({
      resolvedPreview: { to: ['a@b.co'], body: 'Hi' },
    });
    expect(approvalDetailOf(loaded).actions[0].resolvedError).toBeUndefined();

    const failed = mapApiReviewItem({ ...row, kind: 'approval', detail: { ...detail, resolved_error: 'unavailable' } });
    expect(approvalDetailOf(failed).actions[0].resolvedError).toBe('unavailable');
    expect(approvalDetailOf(failed).actions[0].resolvedPreview).toBeUndefined();

    const empty = mapApiReviewItem({ ...row, kind: 'approval', detail: { ...detail, resolved_preview: {} } });
    expect(approvalDetailOf(empty).actions[0].resolvedPreview).toBeUndefined();
  });

  test('an adapted connector call carries the connector display name when the API sends it', () => {
    const detail = { execution_id: 'e', action_path: 'github.merge_a_pull_request' };
    const named = mapApiReviewItem({ ...row, kind: 'approval', detail: { ...detail, connector_name: 'GitHub' } });
    expect(approvalDetailOf(named).actions[0]).toMatchObject({ connector: 'github', connectorName: 'GitHub' });
    const older = mapApiReviewItem({ ...row, kind: 'approval', detail });
    expect(approvalDetailOf(older).actions[0].connectorName).toBeUndefined();
  });

  test('a viewer without argument visibility gets previewAuthorized false', () => {
    const item = mapApiReviewItem({
      ...row,
      kind: 'approval',
      detail: { execution_id: 'e', action_path: 'gmail.send_email', args_preview_authorized: false },
    });
    expect(approvalDetailOf(item).actions[0].previewAuthorized).toBe(false);
    expect(approvalDetailOf(item).actions[0].argsPreview).toEqual([]);
  });

  test('can_resolve reaches the call as canResolve: the viewer may approve or deny it (KRTX-1724)', () => {
    const call = (fields: Partial<ApiReviewItem>) =>
      approvalDetailOf(
        mapApiReviewItem({
          ...row,
          kind: 'approval',
          detail: { execution_id: 'e', action_path: 'gmail.send_email' },
          ...fields,
        }),
      ).actions[0];
    expect(call({ can_resolve: true, status: 'needs_you' }).canResolve).toBe(true);
    expect(call({ can_resolve: false, status: 'waiting' }).canResolve).toBe(false);
  });

  test('resolvers reaches the call: who decides it, for a viewer who may not', () => {
    const call = (fields: Partial<ApiReviewItem>) =>
      approvalDetailOf(
        mapApiReviewItem({
          ...row,
          kind: 'approval',
          detail: { execution_id: 'e', action_path: 'gmail.send_email' },
          ...fields,
        }),
      ).actions[0];
    expect(call({ can_resolve: false, status: 'waiting', resolvers: 'managers' }).resolvers).toBe(
      'managers',
    );
    expect(
      call({ can_resolve: false, status: 'waiting', resolvers: 'managers_and_launcher' }).resolvers,
    ).toBe('managers_and_launcher');
    // Unknown (a raced call, an older server): no field, the host keeps its plain wording.
    expect('resolvers' in call({ resolvers: null })).toBe(false);
    expect('resolvers' in call({})).toBe(false);
  });

  test('expires_at reaches the item and the call as expiresAt; absent means no expiry', () => {
    const expiring = mapApiReviewItem({
      ...row,
      kind: 'approval',
      detail: { execution_id: 'e', action_path: 'gmail.send_email' },
      expires_at: '2026-07-01T10:00:00.000Z',
    });
    expect(expiring.expiresAt).toBe('2026-07-01T10:00:00.000Z');
    expect(approvalDetailOf(expiring).actions[0].expiresAt).toBe('2026-07-01T10:00:00.000Z');
    const open = mapApiReviewItem({
      ...row,
      kind: 'approval',
      detail: { execution_id: 'e', action_path: 'gmail.send_email' },
      expires_at: null,
    });
    expect(open.expiresAt).toBeUndefined();
    expect(approvalDetailOf(open).actions[0].expiresAt).toBeUndefined();
  });

  test('an expired call keeps status expired: Done segment, no verdict', () => {
    const item = mapApiReviewItem({
      ...row,
      kind: 'approval',
      status: 'expired',
      detail: { execution_id: 'e', action_path: 'gmail.send_email' },
    });
    expect(item.status).toBe('expired');
    expect(reviewSegmentForStatus(item.status)).toBe('done');
    expect(reviewVerdictForStatus(item.status)).toBeNull();
  });

  test('a server older than can_resolve: canResolve follows the argument verdict', () => {
    // The same API rule decided `args_preview_authorized` before `can_resolve` existed.
    const call = (authorized?: boolean) =>
      approvalDetailOf(
        mapApiReviewItem({
          ...row,
          kind: 'approval',
          detail: {
            execution_id: 'e',
            action_path: 'gmail.send_email',
            ...(authorized === undefined ? {} : { args_preview_authorized: authorized }),
          },
        }),
      ).actions[0];
    expect(call(false).canResolve).toBe(false);
    expect(call(true).canResolve).toBe(true);
    expect(call().canResolve).toBe(true);
  });

  test('an approval summary names the originating session when its label is known', () => {
    const approval: ApiReviewItem = {
      ...row,
      kind: 'approval',
      origin_session_id: 'ses-1',
      summary: 'gmail.send_email',
      detail: { execution_id: 'e', action_path: 'gmail.send_email' },
    };
    expect(mapApiReviewItem(approval, { sessionLabels: { 'ses-1': 'Launch email' } }).summary).toBe(
      'Launch email',
    );
    expect(mapApiReviewItem(approval).summary).toBe('From a running session');
    expect(mapApiReviewItem(approval).sessionId).toBe('ses-1');
  });

  test('a decision defaults its question to the title and its options to an empty list', () => {
    const item = mapApiReviewItem({ ...row, kind: 'decision', title: 'Which plan?', detail: {} });
    expect(item.detail).toEqual({ question: 'Which plan?', context: undefined, options: [] });
  });

  test('a batch defaults its note to the summary and its children to an empty list', () => {
    const item = mapApiReviewItem({ ...row, kind: 'batch', detail: {} });
    expect(item.detail).toEqual({ note: 'Built from the brief', children: [] });
  });

  test("an output reads the files an agent names in its own keys: artifact first, then each path-valued key", () => {
    const item = mapApiReviewItem({
      ...row,
      detail: {
        title: 'Demo video',
        videoId: 'vid-1',
        contentHash: 'abc123',
        artifact: '/drives/videos/demo/demo.mp4',
        sources: '/drives/videos/demo/sources.json',
        claimLedger: '/drives/videos/demo/claim-ledger.json',
        judge_report: '/workspace/out/judge-report.md',
        folder: '/drives/videos/demo',
        description: 'The final cut, with sources.',
      },
    });
    const detail = (item as Extract<ReviewItem, { kind: 'output' }>).detail;
    expect(detail.files).toEqual([
      { path: '/drives/videos/demo/demo.mp4' },
      { path: '/drives/videos/demo/sources.json', note: 'Sources' },
      { path: '/drives/videos/demo/claim-ledger.json', note: 'Claim ledger' },
      { path: '/workspace/out/judge-report.md', note: 'Judge report' },
    ]);
    expect(detail.preview).toBe('The final cut, with sources.');
    expect(detail.note).toBe('Built from the brief');
  });

  test('an output accepts files as plain paths and drops an entry with no path or a repeat', () => {
    const item = mapApiReviewItem({
      ...row,
      detail: {
        artifacts: ['/drives/out/a.png'],
        files: ['/drives/out/a.png', { path: '/drives/out/b.csv', note: 'Raw data' }, { note: 'no path' }],
      },
    });
    expect((item as Extract<ReviewItem, { kind: 'output' }>).detail.files).toEqual([
      { path: '/drives/out/a.png' },
      { path: '/drives/out/b.csv', note: 'Raw data' },
    ]);
  });
});

describe('humanizeReviewActionPath', () => {
  test('formats connector.action as (Connector) Title Case Action', () => {
    expect(humanizeReviewActionPath('gmail.send_email')).toBe('(Gmail) Send Email');
    expect(humanizeReviewActionPath('google_sheets.rows.append')).toBe(
      '(Google Sheets) Rows Append',
    );
  });

  test('a bare token with no connector prefix is title-cased', () => {
    expect(humanizeReviewActionPath('deploy')).toBe('Deploy');
  });
});

describe('reviewSegmentForStatus', () => {
  test('needs_you and waiting keep their segment; every terminal status is done', () => {
    expect(reviewSegmentForStatus('needs_you')).toBe('needs_you');
    expect(reviewSegmentForStatus('waiting')).toBe('waiting');
    for (const status of ['approved', 'changes_requested', 'rejected', 'done', 'dismissed'] as const) {
      expect(reviewSegmentForStatus(status)).toBe('done');
    }
  });
});

describe('countReviewItemsBySegment', () => {
  test('counts every item once, by status', () => {
    expect(
      countReviewItemsBySegment([
        { status: 'needs_you' },
        { status: 'needs_you' },
        { status: 'waiting' },
        { status: 'approved' },
        { status: 'dismissed' },
      ]),
    ).toEqual({ needs_you: 2, waiting: 1, done: 2 });
  });

  test('an empty list counts zero in every segment', () => {
    expect(countReviewItemsBySegment([])).toEqual({ needs_you: 0, waiting: 0, done: 0 });
  });
});

describe('reviewVerdictForStatus', () => {
  test('maps each terminal status to its verdict; needs_you and waiting have none', () => {
    expect(reviewVerdictForStatus('approved')).toBe('approve');
    expect(reviewVerdictForStatus('rejected')).toBe('reject');
    expect(reviewVerdictForStatus('changes_requested')).toBe('changes');
    expect(reviewVerdictForStatus('done')).toBe('answer');
    expect(reviewVerdictForStatus('dismissed')).toBe('dismiss');
    expect(reviewVerdictForStatus('needs_you')).toBeNull();
    expect(reviewVerdictForStatus('waiting')).toBeNull();
  });
});

describe('reviewItemTarget', () => {
  test('a cr: id acts through the change request flow', () => {
    expect(reviewItemTarget('cr:42')).toEqual({ type: 'change_request', changeRequestId: '42' });
  });

  test('a call: id acts through the connector approval flow', () => {
    expect(reviewItemTarget('call:exec-9')).toEqual({ type: 'connector_call', executionId: 'exec-9' });
  });

  test('any other id is a native review item', () => {
    expect(reviewItemTarget('rv-1')).toEqual({ type: 'review_item', reviewItemId: 'rv-1' });
  });

  test('a bare prefix with no id after it is a native review item', () => {
    expect(reviewItemTarget('cr:')).toEqual({ type: 'review_item', reviewItemId: 'cr:' });
    expect(reviewItemTarget('call:')).toEqual({ type: 'review_item', reviewItemId: 'call:' });
  });
});

test('work and its timeline come from server metadata, never the editable detail', () => {
  const work: import('../../../index').ApiReviewWork = {
    revision: 2,
    next: 'Prepare the draft',
    files: [{ path: 'cut.mp4', ref: 'a'.repeat(40) }],
    reviewer_id: 'owner',
    can_act: true,
    can_takeover: false,
    events: [{
      id: 'note', revision: 1, kind: 'changes', actor_id: 'owner',
      at: row.created_at, feedback: 'Hold the headline', anchor: { path: 'cut.mp4', ms: 8000 },
      delivery: 'sent',
    }, {
      id: 'route', revision: 2, kind: 'escalate', actor_id: 'system',
      at: row.created_at, previous_reviewer_id: 'reviewer',
    }],
  };
  const detail = { work: { ...work, revision: 9 } };
  const mapped = mapApiReviewItem({ ...row, metadata: { work }, detail });
  if (mapped.kind !== 'output') throw Error('Expected an output');
  expect(mapped.detail.work).toEqual(work);
  expect(mapApiReviewItem({ ...row, detail }).detail).not.toHaveProperty('work');
});
