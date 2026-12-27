import { expect, test } from 'bun:test';

import { changeRequestReviewPath, changeRequestSessionPath } from '@kortix/shared/change-request-links';

import { agentLinkTarget, agentPageTarget } from './agent-page-link';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const other = 'aaaaaaaa-0000-4000-8000-000000000009';
const sid = '00000000-0000-4000-8000-000000000003';
const crId = 'cccccccc-0000-4000-8000-000000000004';
const at = (href: string) => agentPageTarget(href, pid, 'Label');
const key = (href: string) => at(href)?.key ?? null;

test('a change request is not a tab: it opens over the page', () => {
  for (const href of [changeRequestSessionPath(pid, sid, crId), changeRequestReviewPath(pid, crId), `https://dev.kortix.com/de${changeRequestReviewPath(pid, crId)}`])
    expect(at(href)).toBeNull();
});

test('what the panel can show opens as its tab', () => {
  const page = (path: string) => key(`/workspaces/${pid}/${path}`);
  expect(page(`sessions/${sid}`)).toBe(`session:${sid}`);
  expect(page('goals/goal_1')).toBe('goal:goal_1');
  expect(page('apps?app=app_1')).toBe('app:app_1');
  for (const section of ['review', 'goals', 'apps', 'artifacts', 'tasks']) expect(page(section)).toBe(section);
});

test('everything else keeps its own page', () => {
  for (const path of ['review?id=call%3A1', 'tasks?task=t1', 'apps/new', 'settings', 'admin/models', 'sessions', 'goals/%E0%A4%A', 'goals/company/launch'])
    expect(at(`/workspaces/${pid}/${path}`)).toBeNull();
  for (const href of [changeRequestSessionPath(other, sid, crId), `/workspaces/${other}/sessions/${sid}`, `/workspaces/${other}/goals`, `https://example.com/workspaces/${pid}/review`, '#top', 'mailto:a@example.test'])
    expect(at(href)).toBeNull();
});

test('a waiting session keeps its page, where it is answered; a waiting goal opens here', () => {
  const link = (place: string | null, href: string, noPanel = false) =>
    ({ closest: () => (place ? { getAttribute: () => place } : null), getAttribute: () => href, hasAttribute: () => noPanel, textContent: 'Open' }) as unknown as Element;
  const session = `/workspaces/${pid}/sessions/${sid}`;
  expect(agentLinkTarget(link('waits', session), pid)).toBeNull();
  expect(agentLinkTarget(link('waits', `/workspaces/${pid}/goals/g1`), pid)?.key).toBe('goal:g1');
  expect(agentLinkTarget(link('chat', session), pid)?.key).toBe(`session:${sid}`);
  expect(agentLinkTarget(link(null, session), pid)).toBeNull();
  expect(agentLinkTarget(link('chat', session, true), pid)).toBeNull();
});
