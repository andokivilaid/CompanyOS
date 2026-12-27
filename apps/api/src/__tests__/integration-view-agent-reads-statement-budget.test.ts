/**
 * A workspace in view mode answers its change-request, review and Files
 * reads in a number of database statements that does not grow with its
 * agents. Real Postgres, the real app, synthetic ids and files.
 *
 * Each of these reads asks what every agent reads on its own (decision AD83:
 * `agentsOwnReads`, `agentsReadingFiles`). Before this suite, that asked the
 * agent rule engine once per agent, and each ask read the `kortix` connector,
 * its rules and the agent's access row: three statements per agent, twice
 * per change-request read. A workspace with a few dozen agents spent ~140
 * statements on one change-request read, and a client that polls its open
 * change requests filled the database pool. The reads now decide every agent
 * from one read of the rules (`loadPlatformConnectorRulesForAgents`).
 *
 * The second part holds that batched read equal to the single read the agent
 * rule gate keeps, for every shape of access row: an assigned set, a missing
 * set, an access row with no set, the manifest's set, and none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { pathAccessSeedWorld, CONFIG, agentFile } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { agentConnectorAccess, changeRequests, connectorPolicies, connectorPolicySets, connectors } = await import('@kortix/db');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { loadPlatformConnectorRules, loadPlatformConnectorRulesForAgents } = await import('../connectors/project-policies');
const { KORTIX_CONNECTOR_SLUG } = await import('../iam/kortix-rules');

const world = pathAccessSeedWorld('kortix-view-agent-reads-');
beforeAll(() => world.setup('integration-view-agent-reads-statement-budget'));
afterAll(() => world.teardown());

/** The world's config with `extra` more agents, each in its own file. */
function configWith(extra: number): Record<string, string> {
  const files: Record<string, string> = { ...CONFIG };
  for (let i = 0; i < extra; i++) files[`agents/extra-${i}.yaml`] = agentFile(`extra-${i}`, ['project.read']);
  return files;
}

/** The `db n=` count of one GET as the owner, from `Server-Timing`. */
async function statements(token: string, path: string): Promise<number> {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  const timing = res.headers.get('server-timing') ?? '';
  await res.text();
  expect(res.status).toBe(200);
  const n = /db;dur=[0-9.]+;desc="n=(\d+)"/.exec(timing)?.[1];
  expect(n).toBeDefined();
  return Number(n);
}

/** The statements of the four reads, in a seeded workspace with `extra` more agents and two change requests. */
async function readsWith(extra: number) {
  const w = await world.workspaceAt('seeded', configWith(extra));
  for (const [number, status] of [[1, 'merged'], [2, 'open']] as const) {
    await db.insert(changeRequests).values({
      accountId: w.accountId,
      projectId: w.projectId,
      number,
      title: `synthetic ${number}`,
      baseRef: 'main',
      headRef: `synthetic-${number}`,
      status,
      createdBy: w.owner,
    });
  }
  const list = await call(w, 'GET', `/v1/workspaces/${w.projectId}/change-requests?status=all`);
  const crId = (list.body as { change_requests: Array<{ cr_id: string }> }).change_requests[0]!.cr_id;
  // The first drives read creates the drive and the owner's folder; the steady read is the one a client polls.
  await statements(w.token, `/v1/drives?projectId=${w.projectId}`);
  return {
    detail: await statements(w.token, `/v1/workspaces/${w.projectId}/change-requests/${crId}`),
    list: await statements(w.token, `/v1/workspaces/${w.projectId}/change-requests?status=all`),
    summary: await statements(w.token, `/v1/workspaces/${w.projectId}/review/summary`),
    drives: await statements(w.token, `/v1/drives?projectId=${w.projectId}`),
  };
}

describe('view mode: reads that decide every agent', () => {
  test('a change request, the change-request list, the review summary and the drives list spend the same statements with 9 agents and with 39', async () => {
    const few = await readsWith(0);
    const many = await readsWith(30);
    // Equal, not "close": one more statement per agent is the regression.
    expect(many).toEqual(few);
  });
});

describe('the rules of many agents in one read', () => {
  test('equal the single read for each agent, in order: an assigned set, a missing set, a row with no set, the manifest set, no row, no agent', async () => {
    const w = await world.workspaceAt('seeded');
    const [kortix] = await db
      .select({ id: connectors.connectorId })
      .from(connectors)
      .where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, KORTIX_CONNECTOR_SLUG)))
      .limit(1);
    expect(kortix?.id).toBeDefined();
    const connectorId = kortix!.id;
    await db.insert(connectorPolicies).values([
      { connectorId, match: 'kortix.sessions.*', action: 'require_approval', position: 0 },
      { connectorId, match: 'kortix.files.*', action: 'always_run', position: 1 },
    ]);
    await db.insert(connectorPolicySets).values([
      { connectorId, name: '@strict', policies: [{ match: 'kortix.*', action: 'block' }] },
      { connectorId, name: '@manifest', policies: [{ match: 'kortix.files.*', action: 'require_approval' }] },
    ]);
    await db.insert(agentConnectorAccess).values([
      { projectId: w.projectId, agentName: 'set-agent', connectorId, policySet: '@strict' },
      { projectId: w.projectId, agentName: 'missing-set-agent', connectorId, policySet: '@gone' },
      { projectId: w.projectId, agentName: 'no-set-agent', connectorId, policySet: null },
    ]);
    const asks = [
      { agentName: 'set-agent', manifestSetName: '@manifest' },
      { agentName: 'missing-set-agent', manifestSetName: null },
      { agentName: 'no-set-agent', manifestSetName: '@manifest' },
      { agentName: 'manifest-agent', manifestSetName: '@manifest' },
      { agentName: 'plain-agent', manifestSetName: null },
      { agentName: null, manifestSetName: '@strict' },
    ];
    const batch = await loadPlatformConnectorRulesForAgents(w.projectId, KORTIX_CONNECTOR_SLUG, asks);
    const single = await Promise.all(asks.map((a) => loadPlatformConnectorRules(w.projectId, KORTIX_CONNECTOR_SLUG, a.manifestSetName, a.agentName)));
    expect(batch).toEqual(single);
    // The shapes the gate tells apart: the access row's set wins; a set it names that is gone blocks (null);
    // a row with no set assigns none (undefined); with no row the manifest's set applies.
    expect(batch.map((r) => (r.setPolicies === undefined ? 'none' : r.setPolicies === null ? 'missing' : r.setPolicies.map((p) => p.match).join(',')))).toEqual([
      'kortix.*',
      'missing',
      'none',
      'kortix.files.*',
      'none',
      'kortix.*',
    ]);
    // The connector's own rules, the seeded ones included, for every agent alike.
    expect(batch[0]!.connectorPolicies.map((p) => p.match)).toEqual(expect.arrayContaining(['kortix.sessions.*', 'kortix.files.*']));
    for (const rules of batch) expect(rules.connectorPolicies).toEqual(batch[0]!.connectorPolicies);
    // A connector the workspace lacks: no rules, and a named set reads as missing.
    expect(await loadPlatformConnectorRulesForAgents(w.projectId, 'no-such-connector', asks.slice(3, 5))).toEqual([
      { connectorPolicies: [], setPolicies: null },
      { connectorPolicies: [], setPolicies: undefined },
    ]);
  });
});
