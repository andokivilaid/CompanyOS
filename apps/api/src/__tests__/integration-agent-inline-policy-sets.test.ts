/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): an agent's own rule set written inline
 * in its file, `agents/<name>.yaml` (Drive-style Access Plan A1.6, decisions
 * AD41 and AD42).
 *
 * - A change of only the agent file that adds an inline set runs the
 *   connector reconcile: the set is stored as the row `@<agent>` of each
 *   connector it names, the gateway reads it, and the agent's grant names it.
 *   A prompt-only edit of the same file runs no reconcile.
 * - A set rename rewrites `accounts.<slug>[].policy_set` in the agent file
 *   and keeps the inline set; a delete is refused while `accounts` names it.
 * - The access route gives `@<agent>` to that agent only.
 * - Removing the inline set, then the agent file, deletes its rows.
 *
 * A split config (the root imports `agents/`) served from its config volume,
 * as its owner. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { and, eq } = await import('drizzle-orm');
const { connectorPolicySets, connectors, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { loadConnectorPolicySetFor } = await import('../connectors/db-deps-rows');
const syncModule = await import('../connectors/sync');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-inline-sets-' });
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-inline-policy-sets');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

const MAIL = 'qa-mail';
const ROOT = [
  'default_agent: worker',
  'imports:',
  '  - agents/',
  'connectors:',
  KORTIX_AGENTS_RULE_ENTRY,
  `  - slug: ${MAIL}`,
  '    provider: mcp',
  '    url: http://127.0.0.1:9/mcp',
  '    policy_sets:',
  '      read_only:',
  '        policies:',
  '          - match: send_*',
  '            action: block',
  'project:',
  '  name: Synthetic',
  '',
].join('\n');

const WORKER = 'agents:\n  worker:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: []\n    secrets: []\n';
/** The support agent's file: `extra` is more lines of its block; `set` its account's rule set. */
const support = (extra = '', description = 'Synthetic.', set = 'read_only') =>
  `agents:\n  support:\n    description: ${description}\n    tools: "*"\n    connectors: [${MAIL}]\n    secrets: []\n    accounts:\n      ${MAIL}:\n        - { account: Team inbox, policy_set: ${set} }\n${extra}`;
const INLINE_MAIL = [
  `      ${MAIL}:`,
  '        description: Support may send, never delete.',
  '        policies:',
  '          - match: delete_*',
  '            action: block',
  '          - match: send_*',
  '            action: always_run',
].join('\n');
const INLINE_KORTIX = ['      kortix:', '        policies:', '          - match: "@agents"', '            action: block'].join('\n');
const inline = (...sets: string[]) => `    policy_sets:\n${sets.join('\n')}\n`;

const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'agents/worker.yaml': WORKER, 'agents/support.yaml': support() };

/** `POST /config/changes` as the owner, on the head. */
async function change(w: Workspace, files: Record<string, string>, removes: string[] = []) {
  return call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: an agent file change',
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
  });
}

/** Waits until `done()` holds, at most `ms` of real time: the steps after a save run after the answer. */
async function until(done: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`not done within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The connector id of `slug` in `w`. */
async function connectorIdOf(w: Workspace, slug: string): Promise<string> {
  const [row] = await db.select({ id: connectors.connectorId }).from(connectors).where(and(eq(connectors.projectId, w.projectId), eq(connectors.slug, slug)));
  return row!.id;
}

/** The stored set names of connector `slug`, sorted. */
async function setsOf(w: Workspace, slug: string): Promise<string[]> {
  const rows = await db.select({ name: connectorPolicySets.name }).from(connectorPolicySets).where(eq(connectorPolicySets.connectorId, await connectorIdOf(w, slug)));
  return rows.map((row) => row.name).sort();
}

describe('A1.6 (AD41 + AD42): an agent\'s own set, inline in its file', () => {
  let w: Workspace;

  beforeAll(async () => {
    w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));
    // The MCP endpoint is unreachable on purpose (no catalog): only its discovery errors.
    const synced = await syncModule.syncProjectConnectors(w.projectId, w.accountId);
    expect(synced.errors.filter((e) => !e.error.includes('https on a public host'))).toEqual([]);
  });

  test('a change of only the agent file adds the inline sets: the reconcile stores @support on qa-mail and kortix, the gateway reads it, the grant names it', async () => {
    expect(await setsOf(w, MAIL)).toEqual(['read_only']);
    expect(await setsOf(w, 'kortix')).toEqual([]);

    const saved = await change(w, { 'agents/support.yaml': support(inline(INLINE_MAIL, INLINE_KORTIX)) });
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    // The reconcile writes each connector on its own: wait for both.
    await until(async () => (await setsOf(w, 'kortix')).includes('@support') && (await setsOf(w, MAIL)).includes('@support'));
    expect(await setsOf(w, MAIL)).toEqual(['@support', 'read_only']);
    expect(await setsOf(w, 'kortix')).toEqual(['@support']);
    const [row] = await db.select().from(connectorPolicySets).where(and(eq(connectorPolicySets.connectorId, await connectorIdOf(w, MAIL)), eq(connectorPolicySets.name, '@support')));
    expect(row!.description).toBe('Support may send, never delete.');
    expect(await loadConnectorPolicySetFor(await connectorIdOf(w, MAIL), '@support')).toEqual([
      { match: 'delete_*', action: 'block', position: 0, conditions: null },
      { match: 'send_*', action: 'always_run', position: 1, conditions: null },
    ]);

    const access = await call(w, 'GET', `/v1/connectors/projects/${w.projectId}/agents/support/access`);
    expect(access.status).toBe(200);
    const cells = Object.fromEntries((access.body.connectors as Array<{ slug: string; policy_set: string | null; problem: string | null }>).map((c) => [c.slug, [c.policy_set, c.problem]]));
    // No account is connected to the synthetic connector; the set is found (not `rule_set_missing`).
    expect(cells[MAIL]).toEqual(['@support', 'no_account']);
    expect(cells.kortix).toEqual(['@support', null]);
    const worker = await call(w, 'GET', `/v1/connectors/projects/${w.projectId}/agents/worker/access`);
    expect((worker.body.connectors as Array<{ slug: string; policy_set: string | null }>).find((c) => c.slug === 'kortix')!.policy_set).toBeNull();
  });

  test('a prompt-only edit of the agent file runs no connector reconcile; an edit of its inline set runs one', async () => {
    const sync = spyOn(syncModule, 'syncProjectConnectors');
    try {
      const prompt = await change(w, { 'agents/support.yaml': support(inline(INLINE_MAIL, INLINE_KORTIX), 'Synthetic, reworded.') });
      expect([prompt.status, prompt.body.status]).toEqual([200, 'applied']);
      const rules = await change(w, { 'agents/support.yaml': support(inline(INLINE_MAIL.replace('always_run', 'require_approval'), INLINE_KORTIX), 'Synthetic, reworded.') });
      expect([rules.status, rules.body.status]).toEqual([200, 'applied']);
      await until(() => sync.mock.calls.length > 0);
      await until(async () => (await loadConnectorPolicySetFor(await connectorIdOf(w, MAIL), '@support'))?.[1]?.action === 'require_approval');
      // One reconcile: the second save's. The first save's steps were decided before it.
      expect(sync.mock.calls).toHaveLength(1);
    } finally {
      sync.mockRestore();
    }
  });

  test('a set rename rewrites the account reference in the agent file and keeps the inline set; a delete is refused while accounts names it', async () => {
    const renamed = await call(w, 'PUT', `/v1/connectors/projects/${w.projectId}/connectors/${MAIL}/policy-sets/read_only/name`, { name: 'quiet' });
    expect(renamed.status).toBe(200);
    const file = fx.fileAtHead(w, 'agents/support.yaml')!;
    expect(file).toContain('policy_set: quiet');
    expect(file).not.toContain('read_only');
    expect(file).toContain('description: Support may send, never delete.');
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('      quiet:');
    await until(async () => (await setsOf(w, MAIL)).includes('quiet'));
    expect(await setsOf(w, MAIL)).toEqual(['@support', 'quiet']);

    const deleted = await call(w, 'DELETE', `/v1/connectors/projects/${w.projectId}/connectors/${MAIL}/policy-sets/quiet`);
    expect(deleted.status).toBe(409);
    expect(deleted.body).toMatchObject({ code: 'policy_set_in_use', agents: ['support'] });
  });

  test('the access route gives @support to support only', async () => {
    const path = (agent: string) => `/v1/connectors/projects/${w.projectId}/agents/${agent}/access/kortix`;
    const other = await call(w, 'PUT', path('worker'), { accounts: [{ connection_id: null, policy_set: '@support' }] });
    expect(other.status).toBe(400);
    expect(other.body).toMatchObject({ code: 'policy_set_missing' });
    const own = await call(w, 'PUT', path('support'), { accounts: [{ connection_id: null, policy_set: '@support' }] });
    expect(own.status).toBe(200);
    expect((await call(w, 'PUT', path('support'), { accounts: [] })).status).toBe(200);
  });

  test('removing the inline set deletes its row; removing the agent file deletes the rest', async () => {
    const dropped = await change(w, { 'agents/support.yaml': support(inline(INLINE_KORTIX), 'Synthetic, reworded.', 'quiet') });
    expect([dropped.status, dropped.body.status]).toEqual([200, 'applied']);
    await until(async () => !(await setsOf(w, MAIL)).includes('@support'));
    expect(await setsOf(w, MAIL)).toEqual(['quiet']);
    expect(await setsOf(w, 'kortix')).toEqual(['@support']);

    const removed = await change(w, {}, ['agents/support.yaml']);
    expect([removed.status, removed.body.status]).toEqual([200, 'applied']);
    await until(async () => (await setsOf(w, 'kortix')).length === 0);
    expect(await setsOf(w, MAIL)).toEqual(['quiet']);
  });
});
