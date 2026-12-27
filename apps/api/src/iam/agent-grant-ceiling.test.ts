/**
 * Non-escalation: a governed agent writes into an agent grant only what it
 * holds itself. Pure half — the writer's permission check is injected.
 */
import { describe, expect, test } from 'bun:test';
import type { AgentGrant } from '@kortix/db';
import { findGrantEscalation, findPermissionBeyond, grantAdditions } from './agent-grant-ceiling';
import { AgentGrantMap } from './agent-grant-map';

const grant = (agent: string, over: Partial<AgentGrant> = {}): AgentGrant => ({
  agent,
  permissions: [],
  connectors: [],
  env: [],
  ...over,
});

const writer = grant('merger', {
  permissions: ['project.read', 'project.agent.write', 'project.gitops.merge'],
  connectors: ['github'],
  env: ['GH_TOKEN'],
  apps: ['dash'],
});
const holds = new Set(writer.permissions as string[]);
const ALL = ['project.read', 'project.agent.write', 'project.gitops.merge', 'project.delete'];

async function escalation(before: AgentGrant[], after: AgentGrant[]) {
  return findGrantEscalation({
    writer,
    writerMayPerform: async (action) => holds.has(action),
    allPermissions: ALL,
    before: new Map(before.map((g) => [g.agent, g])),
    after: new Map(after.map((g) => [g.agent, g])),
  });
}

describe('grantAdditions', () => {
  test('lists only what the new grant adds, per dimension', () => {
    const before = grant('a', { permissions: ['project.read'], env: ['A'], apps: ['x'] });
    const after = grant('a', { permissions: ['project.read', 'project.delete'], env: ['a', 'B'], apps: ['X', 'y'] });
    expect(grantAdditions(before, after)).toEqual({
      permissions: ['project.delete'],
      connectors: [],
      secrets: ['B'],
      apps: ['y'],
    });
  });

  test('from all to a list: an admin write the list names is added, since all asks a person first and a list does not', () => {
    const all = grant('a', { permissions: 'all' });
    expect(grantAdditions(all, grant('a', { permissions: ['project.read', 'project.file.write', 'member.invite', 'workspace.members.manage'] })).permissions).toEqual(['member.invite', 'project.members.manage']);
    expect(grantAdditions(all, grant('a', { permissions: ['project.read', 'project.trigger.create', 'role.read', 'member.read'] })).permissions).toEqual([]);
  });

  test('widening to all adds all; narrowing from all adds nothing', () => {
    expect(grantAdditions(grant('a'), grant('a', { permissions: 'all' })).permissions).toBe('all');
    expect(grantAdditions(grant('a', { connectors: 'all' }), grant('a', { connectors: ['x'] })).connectors).toEqual([]);
    expect(grantAdditions(grant('a', { permissions: 'all' }), grant('a', { permissions: 'all' })).permissions).toEqual([]);
  });

  test('a new agent adds its whole grant; an omitted secrets list means all', () => {
    const added = grantAdditions(undefined, { agent: 'n', permissions: ['project.read'], connectors: [] });
    expect(added.permissions).toEqual(['project.read']);
    expect(added.secrets).toBe('all');
    expect(added.apps).toEqual([]);
  });

  test('"*" inside a list counts as all', () => {
    expect(grantAdditions(grant('a'), grant('a', { apps: ['*'] })).apps).toBe('all');
  });
});

describe('findGrantEscalation', () => {
  test('raising itself to all is refused, naming a permission it lacks', async () => {
    expect(await escalation([writer], [{ ...writer, permissions: 'all' }])).toEqual({
      target: 'merger',
      dimension: 'permissions',
      item: 'project.delete',
    });
  });

  test('granting another agent a subset of its own permissions passes', async () => {
    const helper = grant('helper', { permissions: ['project.read', 'project.agent.write'], connectors: ['github'] });
    expect(await escalation([writer], [writer, helper])).toBeNull();
  });

  test('a secret, connector or App it does not hold is refused', async () => {
    expect(await escalation([writer], [{ ...writer, env: ['GH_TOKEN', 'STRIPE_KEY'] }])).toEqual({
      target: 'merger',
      dimension: 'secrets',
      item: 'STRIPE_KEY',
    });
    expect(await escalation([], [grant('n', { connectors: ['slack'] })])).toMatchObject({ dimension: 'connectors', item: 'slack' });
    expect(await escalation([], [grant('n', { apps: 'all' })])).toMatchObject({ dimension: 'apps', item: 'all' });
  });

  test('secrets compare case-insensitively; an omitted secrets list needs a writer holding all', async () => {
    expect(await escalation([], [grant('n', { env: ['gh_token'] })])).toBeNull();
    expect(await escalation([], [{ agent: 'n', permissions: [], connectors: [] }])).toMatchObject({
      dimension: 'secrets',
      item: 'all',
    });
  });

  test('narrowing or removing an agent while others stay never escalates', async () => {
    const wide = grant('w', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
    expect(await escalation([writer, wide], [writer, grant('w', { permissions: ['project.read'] })])).toBeNull();
    expect(await escalation([writer, wide], [writer])).toBeNull();
  });

  test('an agent holding all never moves itself to a list: it asks a person before an admin write, a list does not', async () => {
    const full = grant('root', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
    const by = (before: AgentGrant[], after: AgentGrant[]) =>
      findGrantEscalation({ writer: full, writerMayPerform: async () => true, allPermissions: ALL, before: new Map(before.map((g) => [g.agent, g])), after: new Map(after.map((g) => [g.agent, g])) });
    const listed = { ...full, permissions: ['project.read', 'member.invite'] };
    expect(await by([full], [listed])).toEqual({ target: 'root', dimension: 'permissions', item: 'member.invite' });
    expect(await by([], [listed])).toEqual({ target: 'root', dimension: 'permissions', item: 'member.invite' });
    expect(await by([full], [full, grant('n', { permissions: ['member.invite'] })])).toBeNull();
    // Every list runs project.write without naming it.
    expect(await by([full], [{ ...full, permissions: ['project.read'] }])).toEqual({ target: 'root', dimension: 'permissions', item: 'project.write' });
    expect(await by([full], [full, grant('n', { permissions: ['project.read'] })])).toBeNull();
    // Already on a list (this session holds an older grant): only what the list gains counts.
    expect(await by([{ ...full, permissions: ['project.read'] }], [{ ...full, permissions: ['project.read', 'project.file.write'] }])).toBeNull();
    expect(await by([listed], [listed])).toBeNull();
  });

  test('a writer holding all may grant all', async () => {
    const full = grant('root', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
    const result = await findGrantEscalation({
      writer: full,
      writerMayPerform: async () => true,
      allPermissions: ALL,
      before: new Map(),
      after: new Map([['n', grant('n', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' })]]),
    });
    expect(result).toBeNull();
  });
});

describe('findGrantEscalation: governance and the default agent (grant maps from the shared builder)', () => {
  const wide = grant('w', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
  const narrow = grant('n', { permissions: ['project.read'] });
  const governed = (grants: AgentGrant[], defaultGrant: AgentGrant | null) => new AgentGrantMap(grants.map((g) => [g.agent, g]), { governed: true, defaultGrant });
  const ungoverned = () => new AgentGrantMap([], { governed: false, defaultGrant: null });
  const full = grant('root', { permissions: 'all', connectors: 'all', env: 'all', apps: 'all' });
  const verdict = (before: AgentGrantMap, after: AgentGrantMap, by: AgentGrant = writer, may: (action: string) => boolean = (a) => holds.has(a)) =>
    findGrantEscalation({ writer: by, writerMayPerform: async (action) => may(action), allPermissions: ALL, before, after });

  test('governed before, ungoverned after (the agents map gone): refused, naming the governance rule', async () => {
    expect(await verdict(governed([writer, wide], writer), ungoverned())).toEqual({ target: 'merger', dimension: 'governance', item: 'agents' });
  });

  test('no agent leaves the workspace ungoverned, even one that holds every grant: its rule sets are a person\'s', async () => {
    expect(await verdict(governed([full, wide], full), ungoverned(), full, () => true)).toMatchObject({ dimension: 'governance' });
  });

  test('every agent disabled (still governed, the default agent unchanged): not a widening', async () => {
    expect(await verdict(governed([writer, wide], null), governed([], null))).toBeNull();
  });

  test('ungoverned before and after: nothing was governed, nothing widens', async () => {
    expect(await verdict(ungoverned(), ungoverned())).toBeNull();
  });

  test('default_agent removed while agents remain: the default session widens to no restriction, refused', async () => {
    expect(await verdict(governed([writer, wide], writer), governed([writer, wide], null))).toEqual({
      target: 'default',
      dimension: 'permissions',
      item: 'project.delete',
    });
  });

  test('default_agent pointed at an agent with a grant the writer does not hold: refused', async () => {
    expect(await verdict(governed([writer, wide], writer), governed([writer, wide], wide))).toMatchObject({ target: 'default', dimension: 'permissions' });
  });

  test('default_agent pointed at an agent whose grant the writer holds: passes', async () => {
    expect(await verdict(governed([writer, narrow], writer), governed([writer, narrow], narrow))).toBeNull();
  });

  test('default_agent named where none was: a default session moves onto that grant, so the writer must hold all of it', async () => {
    expect(await verdict(governed([writer, wide], null), governed([writer, wide], wide))).toMatchObject({ target: 'default', dimension: 'permissions' });
    expect(await verdict(governed([writer, narrow], null), governed([writer, narrow], narrow))).toBeNull();
    expect(await verdict(governed([writer, wide], null), governed([writer, wide], null))).toBeNull();
  });

  test('a writer that holds every grant may remove default_agent or point it anywhere', async () => {
    expect(await verdict(governed([full, wide], full), governed([full, wide], null), full, () => true)).toBeNull();
    expect(await verdict(governed([full, narrow], narrow), governed([full, narrow], full), full, () => true)).toBeNull();
  });

  test('maps that do not come from the builder carry no governance: removing every agent there is a removal', async () => {
    expect(await escalation([writer, wide], [])).toBeNull();
  });

  test('My Kortix turned on (builtin_agents.my_kortix): a governed writer without every grant is refused; a writer that holds every grant may', async () => {
    const { grantsOfManifestText } = await import('../projects/agents/grants');
    const manifest = 'default_agent: merger\nagents:\n  merger:\n    kortix_permissions: [project.read]\n';
    const before = grantsOfManifestText(manifest);
    const after = grantsOfManifestText(`builtin_agents:\n  my_kortix: true\n${manifest}`);
    expect(await verdict(before, after)).toMatchObject({ target: 'mykortix', dimension: 'permissions' });
    expect(await verdict(before, after, full, () => true)).toBeNull();
    expect(await verdict(after, before)).toBeNull();
  });
});

describe('findPermissionBeyond: a person gives an agent, or the default session, only the Kortix permissions it holds', () => {
  const narrow = grant('n', { permissions: ['project.read'] });
  const wide = grant('w', { permissions: ['project.read', 'project.delete'] });
  const governed = (grants: AgentGrant[], defaultGrant: AgentGrant | null) => new AgentGrantMap(grants.map((g) => [g.agent, g]), { governed: true, defaultGrant });
  const ungoverned = () => new AgentGrantMap([], { governed: false, defaultGrant: null });
  const beyond = (before: Map<string, AgentGrant>, after: Map<string, AgentGrant>, may: (action: string) => boolean = (a) => holds.has(a)) =>
    findPermissionBeyond({ mayGive: async (action) => may(action), allPermissions: ALL, before, after });

  test('an action added to an agent that the writer lacks: refused, naming the agent and the action', async () => {
    expect(await beyond(governed([narrow], narrow), governed([wide], narrow))).toEqual({ target: 'w', action: 'project.delete', governance: false });
  });

  test('the agents map removed (governed before, ungoverned after): every agent runs with no grant, so the writer must hold every action', async () => {
    expect(await beyond(governed([narrow], null), ungoverned())).toEqual({ target: 'n', action: 'project.delete', governance: true });
    expect(await beyond(governed([narrow], null), ungoverned(), () => true)).toBeNull();
  });

  test('default_agent removed while agents remain: the default session widens to no restriction, refused', async () => {
    expect(await beyond(governed([narrow], narrow), governed([narrow], null))).toEqual({ target: 'default', action: 'project.delete', governance: false });
  });

  test('default_agent pointed at a wider agent: refused; at an agent whose grant the writer holds, or unchanged: passes', async () => {
    expect(await beyond(governed([narrow, wide], narrow), governed([narrow, wide], wide))).toEqual({ target: 'default', action: 'project.delete', governance: false });
    expect(await beyond(governed([narrow], null), governed([narrow], narrow))).toBeNull();
    expect(await beyond(governed([narrow, wide], wide), governed([narrow, wide], wide))).toBeNull();
  });

  test('default_agent named where none was: a default session moves onto that grant, so the writer must hold all of it', async () => {
    expect(await beyond(governed([narrow, wide], null), governed([narrow, wide], wide))).toEqual({ target: 'default', action: 'project.delete', governance: false });
    expect(await beyond(governed([narrow, wide], null), governed([narrow, wide], null))).toBeNull();
  });

  test('ungoverned before and after, or an agent narrowed or removed: nothing widens', async () => {
    expect(await beyond(ungoverned(), ungoverned())).toBeNull();
    expect(await beyond(governed([wide], null), governed([narrow], null))).toBeNull();
    expect(await beyond(governed([narrow, wide], narrow), governed([narrow], narrow))).toBeNull();
  });

  test('My Kortix turned on gives its platform grant (all): the writer must hold every action; left on, nothing is asked', async () => {
    const myKortix = grant('mykortix', { permissions: 'all' });
    expect(await beyond(governed([narrow], narrow), governed([narrow, myKortix], narrow))).toEqual({ target: 'mykortix', action: 'project.delete', governance: false });
    expect(await beyond(governed([narrow], narrow), governed([narrow, myKortix], narrow), () => true)).toBeNull();
    expect(await beyond(governed([narrow, myKortix], narrow), governed([narrow, myKortix], narrow))).toBeNull();
  });

  test('maps that do not come from the builder carry no governance: only the agents are compared', async () => {
    expect(await beyond(new Map([['n', narrow]]), new Map())).toBeNull();
  });

  test('default_agent pointed at My Kortix (on): a default session runs its platform grant (all), so the writer must hold every action; left so, nothing is asked', async () => {
    const { grantsOfManifestText } = await import('../projects/agents/grants');
    // A governed workspace with no default_agent: a default session there is non-binding (null), as before.
    const base = 'builtin_agents:\n  my_kortix: true\nagents:\n  n:\n    kortix_permissions: [project.read]\n';
    const before = grantsOfManifestText(base);
    const after = grantsOfManifestText(`default_agent: mykortix\n${base}`);
    expect(await beyond(before, after)).toEqual({ target: 'default', action: 'project.delete', governance: false });
    expect(await beyond(before, after, () => true)).toBeNull();
    expect(await beyond(after, after)).toBeNull();
  });
});
