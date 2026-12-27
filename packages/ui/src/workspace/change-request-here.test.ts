import { expect, test } from 'bun:test';

import { changeRequestReviewPath, changeRequestSessionPath } from '@kortix/shared/change-request-links';

import { openChangeRequestHere, registerChangeRequestHost, useChangeRequestStore } from '../internal/stores/change-request-store';
import { changeRequestToOpenHere } from './change-request-here';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const other = 'aaaaaaaa-0000-4000-8000-000000000009';
const sid = '00000000-0000-4000-8000-000000000003';
const crId = 'cccccccc-0000-4000-8000-000000000004';
const review = changeRequestReviewPath(pid, crId);
const session = changeRequestSessionPath(pid, sid, crId);

test('a request opens over any page of its workspace', () => {
  for (const page of ['agent', 'agent/scribe', 'sessions', 'apps', 'goals', 'drive', 'sessions/00000000-0000-4000-8000-000000000008'])
    for (const href of [review, session]) expect(changeRequestToOpenHere(href, pid, `/workspaces/${pid}/${page}`)).toBe(crId);
});

test('Review and its own session show it themselves; other links and workspaces are left alone', () => {
  expect(changeRequestToOpenHere(review, pid, `/workspaces/${pid}/review`)).toBeNull();
  expect(changeRequestToOpenHere(session, pid, `/workspaces/${pid}/sessions/${sid}`)).toBeNull();
  expect(changeRequestToOpenHere(changeRequestReviewPath(other, crId), pid, `/workspaces/${pid}/agent`)).toBeNull();
  for (const path of ['review', 'review?id=call%3A1', `sessions/${sid}`]) expect(changeRequestToOpenHere(`/workspaces/${pid}/${path}`, pid, `/workspaces/${pid}/agent`)).toBeNull();
});

test('a notification opens it here only in its own workspace', () => {
  expect(openChangeRequestHere(pid, crId)).toBe(false);
  const leave = registerChangeRequestHost(pid);
  expect(openChangeRequestHere(other, crId)).toBe(false);
  expect(openChangeRequestHere(pid, crId)).toBe(true);
  expect(useChangeRequestStore.getState().crId).toBe(crId);
  leave();
  expect(useChangeRequestStore.getState()).toEqual({ projectId: null, crId: null });
});
