/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): writes of an agent's own rules in its
 * file (Drive-style Access Plan A1.6 round 2, decisions AD41 and AD42).
 *
 * - The agent page (`GET` then `PUT /agents/:name/config` of the whole block)
 *   saves an agent with an inline set or an `accounts` list, and keeps them.
 * - A change of an inline rule or an account needs what a set swap needs:
 *   the same refusal for a person without `project.connector.write`, the same
 *   outcome for an agent session (the grant ceiling), and, with
 *   `path_access` on, the same suggestion for a person without manage on the
 *   agent file. Content counts, not the set's name.
 *
 * A split config (the root imports `agents/`) served from its config volume,
 * with `path_access` off and on. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { seedMemberWithout } = await import('./helpers/config-change-writers');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-inline-writes-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-inline-policy-sets-writes');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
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
  '      quiet:',
  '        policies:',
  '          - match: "*"',
  '            action: block',
  'project:',
  '  name: Synthetic',
  '',
].join('\n');

const WORKER = 'agents:\n  worker:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: [project.agent.write, project.file.write, project.config.automerge]\n    connectors: []\n    secrets: []\n';
/** `support`: the set `read_only` on qa-mail, its own set on kortix with `@agents` at `action`. */
const support = (action = 'block', set = 'read_only') =>
  `agents:\n  support:\n    description: Synthetic.\n    tools: "*"\n    connectors: [${MAIL}]\n    secrets: []\n    policy_sets:\n      ${MAIL}: ${set}\n      kortix:\n        policies:\n          - match: "@agents"\n            action: ${action}\n`;
/** `sales`: one shared account on qa-mail under `set`. */
const sales = (set = 'read_only') =>
  `agents:\n  sales:\n    description: Synthetic.\n    tools: "*"\n    connectors: [${MAIL}]\n    secrets: []\n    accounts:\n      ${MAIL}:\n        - { account: Team inbox, policy_set: ${set} }\n`;
const CONFIG: Record<string, string> = { 'kortix.yaml': ROOT, 'agents/worker.yaml': WORKER, 'agents/support.yaml': support(), 'agents/sales.yaml': sales() };

/** What an agent session needs to reach the config routes and save an agent's file with no person (automerge). */
const SESSION_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write', 'project.config.automerge'];

/** Where a workspace serves its config from, and whether `path_access` is on. */
type Mode = { store: 'volume' | 'git'; pathAccess: boolean };
const MODES: Mode[] = [
  { store: 'volume', pathAccess: false },
  { store: 'volume', pathAccess: true },
  // Served from git: the save route's own check (`changedPolicySet`) is the only gate.
  { store: 'git', pathAccess: false },
];
const label = (m: Mode) => `${m.store}, path_access ${m.pathAccess ? 'on' : 'off'}`;

/** A workspace with `CONFIG` on git and, `volume`, on its volume (served from it); `path_access` on or off. */
async function workspace(pathAccess: boolean, store: Mode['store'] = 'volume'): Promise<Workspace> {
  if (store === 'git') {
    const w = await fx.workspace('off', { main: CONFIG });
    onGit.add(w.projectId);
    return w;
  }
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  const experimental = { config_volume: true, change_request_automerge: true, ...(pathAccess ? { path_access: true } : {}) };
  await db.update(projects).set({ metadata: { experimental } }).where(eq(projects.projectId, w.projectId));
  return w;
}

/** Workspaces served from git (no volume). */
const onGit = new Set<string>();

/** A file at the head the workspace serves: its volume head, or git `main`. */
const fileAtHead = (w: Workspace, path: string) => (onGit.has(w.projectId) ? fx.fileAt(w.bare, path) : fx.fileAtHead(w, path));

/** The agent block a file at the head declares. */
const blockAtHead = (w: Workspace, agent: string) => (parseYaml(fileAtHead(w, `agents/${agent}.yaml`)!) as { agents: Record<string, Record<string, unknown>> }).agents[agent]!;

/** The prompt an agent block names: inline (`path_access` on), else in its `prompt_file` (the block had none). */
const promptOf = (w: Workspace, block: Record<string, unknown>) => (typeof block.prompt === 'string' ? block.prompt : fileAtHead(w, String(block.prompt_file)));

/** The agent page as `token`: `GET /agents/<agent>/config`, then `PUT` of the whole block it read, changed by `edit`. */
async function agentPage(w: Workspace, token: string, agent: string, edit: (block: Record<string, any>) => void) {
  const read = await call({ ...w, token }, 'GET', `/v1/projects/${w.projectId}/agents/${agent}/config`);
  expect(read.status).toBe(200);
  const block = structuredClone(read.body.block) as Record<string, any>;
  edit(block);
  return call({ ...w, token }, 'PUT', `/v1/projects/${w.projectId}/agents/${agent}/config`, block);
}

/** `POST /config/changes` as `token`, on the head. */
async function change(w: Workspace, token: string, files: Record<string, string>) {
  return call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: an agent file change',
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes: [],
  });
}

/** What a write answered, for comparing two writes: status, outcome, code, and the level it needs (`path_access` on). */
const outcome = (r: { status: number; body: Record<string, any> }) => ({
  status: r.status,
  held: r.body.held === true,
  code: (r.body.reason as { code?: string } | undefined)?.code ?? r.body.code ?? null,
  needs: /needs (read|write|manage) on/.exec(String(r.body.reason?.text ?? r.body.error ?? ''))?.[1] ?? null,
});

/** A person whose project role holds every Manager action but `project.connector.write`, who uses `support` and `sales`, and their bearer. */
async function editorWithoutConnectorWrite(w: Workspace): Promise<string> {
  const editor = await seedMemberWithout(w.projectId, w.accountId, 'inline-editor', ['project.connector.write']);
  // Members use no agent by default: these agents' pages are theirs to read.
  for (const agent of ['support', 'sales']) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: editor.userId, grantedBy: w.owner });
  }
  clearAuthorizeCaches();
  return (await createAccountToken({ accountId: w.accountId, userId: editor.userId, name: 'synthetic-inline-editor' })).secretKey;
}

/** Workspaces whose `worker` already manages `/Config/agents/support.yaml`. */
const managed = new Set<string>();

/** A governed session of `worker` that may save agent files (and `extra`); with `path_access` on, its agent manages `/Config/agents/support.yaml`. */
async function workerSession(w: Workspace, pathAccess: boolean, extra: string[] = []): Promise<string> {
  if (pathAccess && !managed.has(w.projectId)) {
    managed.add(w.projectId);
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await storeGrant(w, 'config', '/Config/agents/support.yaml', { type: 'service_account', id: serviceAccountId }, 'manage');
  }
  return (await fx.agentSession(w, w.owner, [...SESSION_GRANT, ...extra])).bearer.token;
}

const INLINE_KORTIX = { policies: [{ match: '@agents', action: 'block' }] };
const TEAM_INBOX = { [MAIL]: [{ account: 'Team inbox', policy_set: 'read_only' }] };

for (const mode of MODES) {
  describe(`round 2 gap 1 (${label(mode)}): the agent page saves an agent with an inline set or accounts`, () => {
    test('a prompt-only save of an agent with an inline set: 200, and the inline set is still in its file', async () => {
      const w = await workspace(mode.pathAccess, mode.store);
      const saved = await agentPage(w, w.token, 'support', (block) => {
        block.behavior = { ...block.behavior, prompt: 'Support, reworded.' };
      });
      expect(saved.status).toBe(200);
      const after = blockAtHead(w, 'support');
      expect(promptOf(w, after)).toBe('Support, reworded.');
      expect(after.policy_sets).toEqual({ [MAIL]: 'read_only', kortix: INLINE_KORTIX });
    });

    test('a prompt-only save of an agent with accounts: 200, and its accounts are still in its file', async () => {
      const w = await workspace(mode.pathAccess, mode.store);
      const saved = await agentPage(w, w.token, 'sales', (block) => {
        block.behavior = { ...block.behavior, prompt: 'Sales, reworded.' };
      });
      expect(saved.status).toBe(200);
      const after = blockAtHead(w, 'sales');
      expect(promptOf(w, after)).toBe('Sales, reworded.');
      expect(after.accounts).toEqual(TEAM_INBOX);
    });

    test('through the page, an inline rule or an account changed needs what a set swap needs: the person without project.connector.write gets the same answer; the owner saves', async () => {
      const w = await workspace(mode.pathAccess, mode.store);
      const editor = await editorWithoutConnectorWrite(w);
      const swap = await agentPage(w, editor, 'support', (block) => {
        block.policy_sets[MAIL] = 'quiet';
      });
      expect(swap.status).not.toBe(200);
      const inline = await agentPage(w, editor, 'support', (block) => {
        block.policy_sets.kortix = { policies: [{ match: '@agents', action: 'always_run' }] };
      });
      const account = await agentPage(w, editor, 'sales', (block) => {
        block.accounts[MAIL][0].policy_set = 'quiet';
      });
      expect(outcome(inline)).toEqual(outcome(swap));
      expect(outcome(account)).toEqual(outcome(swap));
      expect(blockAtHead(w, 'support').policy_sets).toEqual({ [MAIL]: 'read_only', kortix: INLINE_KORTIX });
      expect(blockAtHead(w, 'sales').accounts).toEqual(TEAM_INBOX);

      const owner = await agentPage(w, w.token, 'support', (block) => {
        block.policy_sets.kortix = { policies: [{ match: '@agents', action: 'always_run' }] };
      });
      expect(owner.status).toBe(200);
      expect(blockAtHead(w, 'support').policy_sets).toEqual({ [MAIL]: 'read_only', kortix: { policies: [{ match: '@agents', action: 'always_run' }] } });
      // `accounts: {}` clears them: the file keeps no key, as `policy_sets: {}` does.
      const cleared = await agentPage(w, w.token, 'sales', (block) => {
        block.accounts = {};
      });
      expect(cleared.status).toBe(200);
      expect('accounts' in blockAtHead(w, 'sales')).toBe(false);
    });
  });

}

for (const pathAccess of [false, true]) {
  describe(`round 2 gap 4 (path_access ${pathAccess ? 'on' : 'off'}): an inline rule changed is a rule-set change for the grant ceiling`, () => {
    // With path_access on, an agent writes another agent's file only when it holds every grant of it (AD20): never `support`, which runs under sets. The level then differs: manage for a rule, write for a prompt.
    for (const extra of [[], ['project.connector.write']]) {
      test(`an agent session${extra.length ? ' that holds project.connector.write' : ''} loosens support's inline kortix rule (@agents block → always_run): the same outcome as a set swap, and nothing lands; a prompt edit does not need it`, async () => {
        const w = await workspace(pathAccess);
        const head = fx.headOf(w);
        const swap = await change(w, await workerSession(w, pathAccess, extra), { 'agents/support.yaml': support('block', 'quiet') });
        const loosen = await change(w, await workerSession(w, pathAccess, extra), { 'agents/support.yaml': support('always_run') });
        expect(swap.body.status).not.toBe('applied');
        expect(outcome(loosen)).toEqual(outcome(swap));
        expect(fx.headOf(w)).toBe(head);
        const prompt = await change(w, await workerSession(w, pathAccess, extra), { 'agents/support.yaml': support().replace('description: Synthetic.', 'description: Synthetic, reworded.') });
        if (pathAccess) {
          expect([outcome(swap).needs, outcome(prompt).needs]).toEqual(['manage', 'write']);
        } else {
          expect([prompt.status, prompt.body.status]).toEqual([200, 'applied']);
          // The ceiling holds the agent that holds project.connector.write: no agent changes a set (AD20).
          if (extra.length) expect(outcome(swap).code).toBe('agent_grant_escalation');
        }
      });
    }
  });
}

describe('round 2 gap 4 (path_access on): a person without manage on the agent file', () => {
  test('write on /Config/agents/support.yaml: a prompt edit lands; an inline rule loosened is a suggestion, as a set swap is', async () => {
    const w = await workspace(true);
    const person = await personWithId(w, { actions: ['project.read', 'project.gitops.read'] }, 'inlinewriter');
    await storeGrant(w, 'config', '/Config/agents/support.yaml', { type: 'user', id: person.userId }, 'write');
    const prompt = await change(w, person.bearer, { 'agents/support.yaml': support().replace('description: Synthetic.', 'description: Synthetic, reworded.') });
    expect([prompt.status, prompt.body.status]).toEqual([200, 'applied']);
    const swap = await change(w, person.bearer, { 'agents/support.yaml': support('block', 'quiet').replace('description: Synthetic.', 'description: Synthetic, reworded.') });
    expect(outcome(swap)).toMatchObject({ status: 202, held: true });
    const other = await personWithId(w, { actions: ['project.read', 'project.gitops.read'] }, 'inlinewriter2');
    await storeGrant(w, 'config', '/Config/agents/support.yaml', { type: 'user', id: other.userId }, 'write');
    const loosen = await change(w, other.bearer, { 'agents/support.yaml': support('always_run').replace('description: Synthetic.', 'description: Synthetic, reworded.') });
    expect(outcome(loosen)).toEqual(outcome(swap));
    expect(blockAtHead(w, 'support').policy_sets).toEqual({ [MAIL]: 'read_only', kortix: INLINE_KORTIX });
  });
});
