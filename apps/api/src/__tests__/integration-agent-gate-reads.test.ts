/**
 * The agent rule gate reads everything it decides with in one statement
 * (`loadGateRules`, connectors/project-policies.ts). These tests hold that
 * read equal to the readers the rules page and the gateway use, for every
 * shape of stored rules, and hold what it costs and what it keeps.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accountMembers, agentConnectorAccess, connectorPolicies, connectorPolicySets, connectorProjectPolicies, connectors, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { loadGateRules, loadPlatformConnectorRules, loadProjectPoliciesFor } from '../connectors/project-policies';
import { loadedProjectMetadata } from '../feature-flags/for-project';
import { KORTIX_CONNECTOR_SLUG } from '../iam/kortix-rules';
import { app } from '../index';
import { runWithContext } from '../lib/request-context';
import { stageSnapshot } from '../lib/server-timing';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

/** What the session read may run on this fixture. Measured 2026-12-25: 35 when the gate read its rows one by one, 31 now. */
const BUDGET = 32;
let mine: SeededProject;
let other: SeededProject;
let owner: string;

const CONDITIONS = [{ arg: 'path', match: '/Finance/*' }];
const addConnector = async (project: SeededProject, slug: string) =>
  (await db.insert(connectors).values({ accountId: project.account_id, projectId: project.project_id, slug, name: slug, providerType: 'mcp', status: 'active', config: {} }).returning({ id: connectors.connectorId }))[0]!.id;

const same = async (agent: string | null, manifestSet: string | null) => {
  const read = await loadGateRules(mine.project_id, agent, manifestSet, { keepMetadata: true, keepProject: false });
  const own = await loadPlatformConnectorRules(mine.project_id, KORTIX_CONNECTOR_SLUG, manifestSet, agent);
  const order = <T extends { match: string }>(rules: T[]) => [...rules].sort((a, b) => a.match.localeCompare(b.match));
  expect(order(read.projectPolicies)).toEqual(order(await loadProjectPoliciesFor(mine.project_id)));
  expect({ ...read.own, connectorPolicies: order(read.own.connectorPolicies) }).toEqual({ ...own, connectorPolicies: order(own.connectorPolicies) });
  return read;
};

beforeAll(async () => {
  localTestDatabaseUrl();
  mine = await seedProject('gate-reads');
  other = await seedProject('gate-reads-other');
  owner = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: mine.account_id, userId: owner, accountRole: 'owner' });
}, 60_000);

beforeEach(async () => {
  for (const { project_id: id } of [mine, other]) {
    await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, id));
    await db.delete(connectors).where(eq(connectors.projectId, id));
  }
});

afterAll(() => removeSeeded([mine, other]));

test('with no rules, no connector and an unknown project it answers as the readers do', async () => {
  expect((await same('helper', null)).own).toEqual({ connectorPolicies: [], setPolicies: undefined });
  // A set the manifest names, with no connector to hold it: missing, so the caller blocks.
  expect((await same('helper', 'strict')).own.setPolicies).toBeNull();
  const unknown = await loadGateRules(crypto.randomUUID(), 'helper', 'strict', { keepMetadata: true, keepProject: false });
  expect(unknown).toEqual({ projectPolicies: [], own: { connectorPolicies: [], setPolicies: null } });
});

test('it reads the rules, the agent\'s access row and its set as the readers do, and no other project\'s, connector\'s or agent\'s', async () => {
  const kortix = await addConnector(mine, KORTIX_CONNECTOR_SLUG);
  const mail = await addConnector(mine, 'mail');
  const foreign = await addConnector(other, KORTIX_CONNECTOR_SLUG);
  await db.insert(connectorProjectPolicies).values([
    { projectId: mine.project_id, match: 'kortix.sessions.*', action: 'require_approval', position: 0 },
    { projectId: mine.project_id, match: 'mail.send', action: 'block', position: 1, conditions: CONDITIONS },
    // Conditions no reader understands: kept as invalid, never dropped.
    { projectId: mine.project_id, match: 'kortix.files.*', action: 'always_run', position: 2, conditions: { broken: true } as never },
    { projectId: other.project_id, match: 'foreign.project', action: 'block', position: 0 },
  ]);
  await db.insert(connectorPolicies).values([
    { connectorId: kortix, match: 'goals.*', action: 'block', position: 0 },
    { connectorId: kortix, match: 'drives.*', action: 'require_approval', position: 1, conditions: CONDITIONS },
    { connectorId: mail, match: 'other.connector', action: 'block', position: 0 },
    { connectorId: foreign, match: 'foreign.connector', action: 'block', position: 0 },
  ]);
  await db.insert(connectorPolicySets).values([
    { connectorId: kortix, name: 'strict', policies: [{ match: '*', action: 'block' }] },
    { connectorId: kortix, name: 'broken', policies: { not: 'a list' } as never },
    { connectorId: foreign, name: 'elsewhere', policies: [{ match: '*', action: 'always_run' }] },
  ]);
  const access = (agentName: string, connectorId: string, policySet: string | null, project = mine) => ({ projectId: project.project_id, connectorId, agentName, policySet });
  await db.insert(agentConnectorAccess).values([
    access('set', kortix, 'strict'),
    access('plain', kortix, null),
    access('broken', kortix, 'broken'),
    access('missing', kortix, 'gone'),
    access('elsewhere', kortix, 'elsewhere'),
    access('mailer', mail, 'strict'),
    access('helper', foreign, 'elsewhere', other),
  ]);

  const block = [expect.objectContaining({ match: '*', action: 'block' })];
  const expected: [agent: string | null, manifestSet: string | null, set: unknown][] = [
    ['set', null, block],
    // The access row decides over the manifest, also when it names no set.
    ['plain', 'strict', undefined],
    ['broken', null, null],
    ['missing', null, null],
    ['elsewhere', null, null],
    // No access row on `kortix`: the manifest's set.
    ['mailer', null, undefined],
    ['mailer', 'strict', block],
    ['helper', 'strict', block],
    ['helper', 'gone', null],
    [null, 'strict', block],
    [null, null, undefined],
  ];
  for (const [agent, manifestSet, set] of expected) {
    const read = await same(agent, manifestSet);
    expect([agent, manifestSet, read.own.setPolicies]).toEqual([agent, manifestSet, set as never]);
    expect(read.projectPolicies.map((p) => p.match).sort()).toEqual(['kortix.files.*', 'kortix.sessions.*', 'mail.send']);
    expect(read.own.connectorPolicies.map((p) => p.match).sort()).toEqual(['drives.*', 'goals.*']);
  }
});

test('it is one statement, two with a set, and keeps the metadata only when asked', async () => {
  const kortix = await addConnector(mine, KORTIX_CONNECTOR_SLUG);
  await db.insert(connectorPolicySets).values({ connectorId: kortix, name: 'strict', policies: [] });
  const cost = (set: string | null, keepMetadata: boolean) =>
    runWithContext('GET', '/gate', async () => {
      await loadGateRules(mine.project_id, 'helper', set, { keepMetadata, keepProject: false });
      return [stageSnapshot().db?.count, loadedProjectMetadata(mine.project_id) !== undefined];
    });
  expect(await cost(null, true)).toEqual([1, true]);
  expect(await cost('strict', false)).toEqual([2, false]);
});

test('a session\'s request spends one statement on its rules, and a rule still blocks it', async () => {
  await addConnector(mine, KORTIX_CONNECTOR_SLUG);
  const sessionId = await seedSession(mine, owner);
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: mine.account_id, projectId: mine.project_id, status: 'active' });
  const token = (await createAccountToken({
    accountId: mine.account_id, userId: owner, projectId: mine.project_id, sessionId, name: 'gate-reads',
    agentGrant: { agent: 'helper', permissions: 'all', connectors: 'all', env: 'all', apps: 'all' },
  })).secretKey;
  const read = () => app.request(`/v1/workspaces/${mine.project_id}/sessions/${sessionId}`, { headers: { authorization: `Bearer ${token}` } });
  await read();
  const res = await read();
  expect(res.status).toBe(200);
  const statements = Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1] ?? 0);
  expect(statements).toBeGreaterThan(0);
  expect(statements).toBeLessThanOrEqual(BUDGET);
  await db.insert(connectorProjectPolicies).values({ projectId: mine.project_id, match: 'kortix.sessions.get', action: 'block', position: 0 });
  expect((await read()).status).toBe(403);
});
