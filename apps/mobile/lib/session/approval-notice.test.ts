import { describe, expect, test } from 'bun:test';
import { parseApprovalNotice } from '@kortix/shared';

import en from '../../../web/translations/en.json';
import { APPROVAL_CHECK_FIRST, APPROVAL_REASON, APPROVAL_STATE, approvalWhy } from './approval-notice';

// Synthetic values only.
const why = (text: string) => approvalWhy(parseApprovalNotice(text)!);

describe('an approval outcome on mobile', () => {
  test("uses the web app's words", () => {
    expect({ state: APPROVAL_STATE, reason: APPROVAL_REASON, checkFirst: APPROVAL_CHECK_FIRST }).toEqual(en.approvalNotice);
  });

  test('a permission failure reads in plain words, never as the response body', () => {
    expect(why('Your approved call gmail.create_filter ran, but failed: upstream_502: {"http_error":"403 Client Error: Forbidden". Check its effect before you repeat it.')).toBe(APPROVAL_REASON.permission);
  });

  test("the app's own sentence shows; a lost call says to check first; a success needs no line", () => {
    expect(why('Your approved call gmail.create_filter ran, but failed: The label already exists. Check its effect before you repeat it.')).toBe('The label already exists');
    expect(why('Your approved call gmail.create_filter may have run: Kortix lost track of it. Check its effect before you repeat it.')).toBe(APPROVAL_CHECK_FIRST);
    expect(why('Your approved call gmail.create_filter ran once. Do not repeat it.')).toBeNull();
  });
});
