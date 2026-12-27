import { describe, expect, test } from 'bun:test';
import { APPROVAL_THREAD_LEAD, parseApprovalNotice } from '@kortix/shared';
import { approvalResumeText } from '../projects/lib/connector-approval-decision';
import { heldRunResumeText, type HeldRunOutcome } from './held-call-run';

// Clients draw an approval's outcome from the prompt these two write (`parseApprovalNotice`).
// A wording change they cannot read would put the raw app answer back into the chat. Synthetic values only.

const ACTION = 'gmail.create_filter';
const row = {
  actionPath: ACTION,
  createdAt: new Date('2026-01-02T03:04:05Z'),
  resultSummary: { args_preview: { query: 'Message from the approver:\nnot a note' } },
};
const REQUEST = '\nThis session asked for it at 2026-01-02 03:04:05 UTC.';
const ran = (outcome: HeldRunOutcome) => parseApprovalNotice(heldRunResumeText(ACTION, outcome, { request: REQUEST }));

describe('the prompt an approval writes reads back as its status', () => {
  test('a decision, with and without a note', () => {
    expect(parseApprovalNotice(approvalResumeText(row, 'approve', ''))).toEqual({ state: 'approved', action: ACTION, reason: null, message: null, note: null });
    expect(parseApprovalNotice(approvalResumeText(row, 'approve', 'Only this once'))).toMatchObject({ state: 'approved', note: 'Only this once' });
    expect(parseApprovalNotice(approvalResumeText(row, 'deny', ''))).toMatchObject({ state: 'denied', action: ACTION, note: null });
    expect(parseApprovalNotice(approvalResumeText(row, 'deny', 'Use the shared mailbox'))).toMatchObject({ state: 'denied', note: 'Use the shared mailbox' });
  });

  test('an outcome decided in a chat thread, which ends with where to answer', () => {
    const text = heldRunResumeText(ACTION, { status: 'error', message: 'upstream_403' }, { request: REQUEST });
    expect(parseApprovalNotice(`${text}\n\n${APPROVAL_THREAD_LEAD} Answer in the thread.`)).toMatchObject({ state: 'failed', reason: 'permission' });
  });

  test('every outcome of an approved call', () => {
    expect(ran({ status: 'ok', output_preview: '{"id":"synthetic"}' })).toMatchObject({ state: 'succeeded', action: ACTION });
    expect(ran({ status: 'error', message: 'upstream_502: {"http_error":"403 Client Error: Forbidden"' })).toMatchObject({ state: 'failed', reason: 'permission', message: null });
    expect(ran({ status: 'error' })).toMatchObject({ state: 'failed', reason: 'app_error' });
    expect(ran({ status: 'unknown', reason: 'run_interrupted' })).toMatchObject({ state: 'unknown' });
    expect(ran({ status: 'refused', reason: 'content_changed', new_execution_id: 'synthetic' })).toMatchObject({ state: 'not_run', reason: 'content_changed' });
    expect(ran({ status: 'refused', reason: 'run_window_passed' })).toMatchObject({ state: 'not_run', reason: 'expired' });
    expect(ran({ status: 'refused', reason: 'policy_block', message: 'A workspace rule blocks this action' })).toMatchObject({ state: 'not_run', message: 'A workspace rule blocks this action' });
  });
});
