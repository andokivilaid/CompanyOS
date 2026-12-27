import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createKortix, type ProjectResourceGrant } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';

const win = new Window({ url: 'http://app.test/' });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'HTMLElement', 'HTMLInputElement', 'Node', 'NodeFilter', 'MutationObserver', 'Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : Reflect.get(win, key),
  });
}
const { createRoot } = await import('react-dom/client');
const { AgentAccessDialog, agentAccessPlan, agentAudience, inWorkspace } = await import('./access-dialog-agent');
const { changeProjectRole, grantInProject } = await import('./access-writers');

createKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'token' });

let access: unknown = {};
let resources: unknown = {};
/** Every write, as `METHOD /path` with its body. */
let writes: Array<[string, unknown]> = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  writes = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input));
    const method = init?.method ?? request?.method ?? 'GET';
    const raw = init?.body ?? (request && method !== 'GET' ? await request.text() : undefined);
    if (method !== 'GET') writes.push([`${method} ${url.pathname.replace('/v1', '')}`, raw ? JSON.parse(String(raw)) : null]);
    // A refetch after the save reads back what the dialog opened on.
    const body =
      method !== 'GET' ? {} : url.pathname.endsWith('/assignments') ? { assignments: [{ assignment_id: 'as-1' }] } : url.pathname.endsWith('/access') ? access : resources;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

let root: Root | undefined;
let client: QueryClient;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  client?.clear();
  document.body.innerHTML = '';
  globalThis.fetch = realFetch;
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  void win.happyDOM.close();
});

const grant = (type: ProjectResourceGrant['principal_type'], id: string, over: Partial<ProjectResourceGrant> = {}) =>
  ({ grant_id: `g-${id}`, resource_type: 'agent', resource_id: 'scout', principal_type: type, principal_id: id, principal_label: `${id}@example.test`, expires_at: null, ...over }) as ProjectResourceGrant;

const member = (id: string) => ({ user_id: id, email: `${id}@example.test`, account_role: 'member', project_role: 'member', effective_project_role: 'member', has_implicit_access: false });

async function open(grants: ProjectResourceGrant[], focus: ProjectResourceGrant | null = null) {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  resources = { resources: { agents: [{ id: 'scout', name: 'scout' }], skills: [] }, grants };
  access = { project_id: 'p1', account_id: 'a1', can_manage: true, members: [member('u1'), member('u2')], group_access: [] };
  client.setQueryData(qk.project.resourceGrants('p1'), resources);
  client.setQueryData(qk.project.access('p1'), access);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <AgentAccessDialog open onOpenChange={() => {}} accountId="a1" projectId="p1" agentName="scout" agentLabel="Scout" focus={focus} />
      </QueryClientProvider>,
    ),
  );
}
const SCOPE = { scope_type: 'project', scope_id: 'p1' };
/** The grant that gives one principal the use of one agent. */
const AGENT_USE = { ...SCOPE, role_key: 'agent-user', object_type: 'agent', object_id: 'scout' };
const text = () => document.body.textContent ?? '';
const radio = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) => (el.closest('label') ?? document.querySelector(`label[for="${el.id}"]`) ?? el.parentElement)?.textContent?.includes(label));
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
const click = async (el: HTMLElement | undefined) => {
  if (!el) throw new Error('missing control');
  await act(async () => el.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
};

test('it reads "Who can use Scout", opens on the people who have it, and Save is off', async () => {
  await open([grant('member', 'u1')]);
  expect(text()).toContain('Who can use Scout');
  expect(text()).toContain('u1@example.test');
  expect(document.querySelectorAll('[role="radio"]').length).toBe(2);
  expect(button('Save').disabled).toBe(true);
  // Role and expiry belong to an add or an edit, not to the list.
  expect(document.querySelector('#agent-access-role')).toBeNull();
});

test('Everyone writes the real grant to the workspace and keeps the people', async () => {
  await open([grant('member', 'u1')]);
  await click(radio('Everyone in'));
  // Everyone keeps their own role; only the expiry applies.
  expect(document.querySelector('#agent-access-role')).toBeNull();
  expect(document.querySelector('#agent-access-expires')).not.toBeNull();
  await click(button('Save'));
  expect(writes.length).toBe(1);
  expect(writes[0]![0]).toStartWith('POST ');
  expect(writes[0]![1]).toEqual({ ...AGENT_USE, principal_type: 'project', principal_id: 'p1' });
});

test('Specific instead of everyone deletes the workspace grant', async () => {
  await open([grant('project', 'p1'), grant('member', 'u1')]);
  await click(radio('Specific people'));
  await click(button('Save'));
  expect(writes).toEqual([[expect.stringMatching(/^DELETE .*\/g-p1$/), null]]);
});

test('a choice that leaves nobody says who can still use the agent', async () => {
  await open([grant('project', 'p1')]);
  await click(radio('Specific people'));
  expect(text()).toContain('Nobody is picked. Only workspace managers can use it.');
});

test('editing one person opens the same modal with their role and expiry', async () => {
  const row = grant('member', 'u1', { expires_at: '2030-05-01T21:59:59.000Z' });
  await open([row, grant('member', 'u2')], row);
  expect(text()).toContain('Who can use Scout');
  expect(text()).toContain('Role and expiry for u1@example.test.');
  expect(document.querySelector('#agent-access-role')).not.toBeNull();
  expect(button('Save').disabled).toBe(true);
});

const NOTHING = { role: false, expires: false };
const members = (memberIds: string[], groupIds: string[] = [], inviteEmails: string[] = []) => ({ audience: 'members' as const, picked: { memberIds, groupIds, inviteEmails } });

test('the plan adds, invites and removes only what changed', () => {
  const now = [grant('member', 'u1'), grant('group', 'g1')];
  expect(agentAudience(now)).toEqual(members(['u1'], ['g1']));
  expect(agentAccessPlan(now, members(['u1', 'u2'], ['g1'], ['new@example.test']), NOTHING, null)).toEqual({
    everyone: false,
    add: [{ type: 'member', id: 'u2' }],
    invite: ['new@example.test'],
    edit: false,
    revoke: [],
  });
  expect(agentAccessPlan(now, members(['u1']), NOTHING, null).revoke).toEqual([now[1]!]);
  expect(agentAccessPlan(now, members(['u1'], ['g1']), { role: true, expires: false }, now[0]!).edit).toBe(true);
});

test('one person stays editable while everyone has the agent', async () => {
  const row = grant('member', 'u1');
  const now = [grant('project', 'p1'), row];
  await open(now, row);
  expect(document.querySelector('#agent-access-role')).not.toBeNull();
  // Their new expiry is theirs, not everyone's.
  expect(agentAccessPlan(now, agentAudience(now), { role: false, expires: true }, row)).toMatchObject({ everyone: false, edit: true, revoke: [] });
  expect(agentAccessPlan(now, agentAudience(now), { role: false, expires: true }, null)).toMatchObject({ everyone: true, edit: false });
});

test('a person or group already in the workspace is known, so giving the agent leaves the role alone', () => {
  const roster = {
    members: [{ ...member('manager'), project_role: 'manager' }, { ...member('viaGroup'), project_role: null }, { ...member('outside'), project_role: null, effective_project_role: null }],
    group_access: [{ group_id: 'g1', group_name: 'g1', built_in_role: 'member', custom_role_policies: [], resource_grants: [] }],
  } as never;
  const known = (type: 'member' | 'group', id: string) => inWorkspace(roster, { type, id });
  expect([known('member', 'manager'), known('member', 'viaGroup'), known('member', 'outside'), known('group', 'g1'), known('group', 'g2')]).toEqual([true, true, false, true, false]);
});

test('a role change that leaves the expiry alone keeps it', async () => {
  const change = { builtin: 'member' as const, roleChanged: true, expiryChanged: false };
  await changeProjectRole('a1', 'p1', { type: 'group', id: 'g1' }, { ...change, current: { kind: 'builtin', role: 'manager' }, roleId: null, expiresIso: undefined });
  expect(writes).toEqual([[expect.stringMatching(/^PATCH /), { role: 'member' }]]);
  writes = [];
  await changeProjectRole('a1', 'p1', { type: 'member', id: 'u1' }, { ...change, current: { kind: 'custom', roleId: 'r1' }, roleId: 'r2', expiresIso: '2030-01-01T00:00:00.000Z' });
  expect(writes.at(-1)![1]).toMatchObject({ role_id: 'r2', expires_at: '2030-01-01T00:00:00.000Z' });
});

test('granting a person writes their workspace role, a custom role once, then the agent', async () => {
  await grantInProject('a1', 'p1', { type: 'member', id: 'u2' }, { builtin: 'member', roleId: 'r1', expiresIso: '2030-01-01T00:00:00.000Z', agentIds: ['scout'] });
  expect(writes.map(([, body]) => body)).toEqual([
    { role: 'member' },
    { ...SCOPE, principal_type: 'user', principal_id: 'u2', role_id: 'r1', expires_at: '2030-01-01T00:00:00.000Z' },
    { ...AGENT_USE, principal_type: 'user', principal_id: 'u2', expires_at: '2030-01-01T00:00:00.000Z' },
  ]);
});

test('granting a group attaches it with the expiry, then gives the agent', async () => {
  await grantInProject('a1', 'p1', { type: 'group', id: 'g1' }, { builtin: 'manager', roleId: null, expiresIso: '2030-01-01T00:00:00.000Z', agentIds: ['scout'] });
  expect(writes.length).toBe(2);
  expect(JSON.stringify(writes[0]![1])).toContain('2030-01-01T00:00:00.000Z');
  expect(writes[1]![1]).toEqual({ ...AGENT_USE, principal_type: 'group', principal_id: 'g1', expires_at: '2030-01-01T00:00:00.000Z' });
});

test('replacing a custom role reads the assignment id back before it revokes', async () => {
  await changeProjectRole('a1', 'p1', { type: 'member', id: 'u1' }, {
    current: { kind: 'custom', roleId: 'r1' },
    builtin: 'member',
    roleId: null,
    roleChanged: true,
    expiryChanged: false,
    expiresIso: undefined,
  });
  expect(writes.map(([path]) => path.split(' ')[0])).toEqual(['PUT', 'DELETE']);
});
