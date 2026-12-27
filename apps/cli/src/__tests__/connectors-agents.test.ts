import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { runConnectors } from '../commands/connectors.ts';
import { stripAnsi } from '../style.ts';

// `kortix connectors agents <slug>` against a fake API answering
// GET /v1/connectors/workspaces/:id/connectors/:slug/agents with the real shape
// (connectors/agent-rules-matrix.ts `connectorAgentsView`).

const PROJECT = 'project-1';
const ROUTE = `/v1/connectors/workspaces/${PROJECT}/connectors/notion/agents`;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ENV_KEYS = ['KORTIX_TOKEN', 'KORTIX_API_URL', 'KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'KORTIX_DISABLE_SANDBOX_ENV_FILE'] as const;
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_STDOUT_WRITE = process.stdout.write;

/** One shared Notion account allowlisted to `researcher`; writer and worker hold the grant only. */
const ALLOWLISTED = {
  slug: 'notion',
  policy_sets: [],
  agents: [
    { agent: 'researcher', granted: true, policy_set: null, policy_set_missing: false, may_use: true, can_call: true, blocked_by: null, accounts: [{ connection_id: ACCOUNT, label: 'Team Notion', connected: true }] },
    { agent: 'support', granted: false, policy_set: null, policy_set_missing: false, may_use: false, can_call: false, blocked_by: 'not_granted', accounts: [] },
    { agent: 'worker', granted: true, policy_set: null, policy_set_missing: false, may_use: false, can_call: false, blocked_by: 'no_account', accounts: [] },
    { agent: 'writer', granted: true, policy_set: null, policy_set_missing: false, may_use: false, can_call: false, blocked_by: 'no_account', accounts: [] },
  ],
  accounts: [
    { connection_id: ACCOUNT, label: 'Team Notion', is_default: true, connected: true, shared_with_everyone: false, allowed_agents: ['researcher'], allowed_people: 0, agents: ['researcher'] },
  ],
  private_accounts: 1,
};

let saved: Record<string, string | undefined>;
let stdout = '';
let answer: unknown = ALLOWLISTED;
let paths: string[] = [];

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.KORTIX_TOKEN = 'kortix_pat_test';
  process.env.KORTIX_API_URL = 'https://api.test/v1';
  process.env.KORTIX_PROJECT_ID = PROJECT;
  process.env.KORTIX_DISABLE_SANDBOX_ENV_FILE = '1';
  stdout = '';
  paths = [];
  answer = ALLOWLISTED;
  (process.stdout as any).write = (chunk: unknown) => ((stdout += String(chunk)), true);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    return url.pathname === ROUTE ? Response.json(answer) : Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  (process.stdout as any).write = ORIGINAL_STDOUT_WRITE;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const lineOf = (text: string, start: string) => text.split('\n').find((line) => line.trimStart().startsWith(start)) ?? '';

describe('kortix connectors agents <slug>', () => {
  test('an account allowlisted to one agent: only that agent can call; the granted others are refused; the account names its allowlist', async () => {
    expect(await runConnectors(['agents', 'notion'])).toBe(0);
    const out = stripAnsi(stdout);
    expect(paths).toEqual([ROUTE]);
    expect(lineOf(out, 'researcher')).toMatch(/can call\s+base rules · via Team Notion$/);
    expect(lineOf(out, 'writer')).toMatch(/refused\s+base rules · no shared account allows it$/);
    expect(lineOf(out, 'worker')).toMatch(/refused\s+base rules · no shared account allows it$/);
    expect(lineOf(out, 'support')).toMatch(/support\s+no access$/);
    expect(out).toContain('Team Notion');
    expect(out).toContain(`${ACCOUNT} · default`);
    expect(out).toContain('allowed: only researcher');
    expect(out).toContain("+ 1 private account(s): an agent uses one only in its owner's private sessions");
    expect(out).toContain('kortix connectors connections share <connection-id> --agent <name>');
  });

  test('--json prints the route answer unchanged, can_call and the account allowlist included', async () => {
    expect(await runConnectors(['agents', 'notion', '--json'])).toBe(0);
    expect(JSON.parse(stdout)).toEqual(ALLOWLISTED);
  });

  test('an open account that is not signed in: the granted agent is allowed, it cannot call until a sign-in', async () => {
    answer = {
      slug: 'notion',
      policy_sets: [],
      agents: [{ agent: 'writer', granted: true, policy_set: 'read_only', policy_set_missing: false, may_use: true, can_call: false, blocked_by: 'not_signed_in', accounts: [{ connection_id: ACCOUNT, label: 'Team Notion', connected: false }] }],
      accounts: [{ connection_id: ACCOUNT, label: 'Team Notion', is_default: false, connected: false, shared_with_everyone: true, allowed_agents: [], allowed_people: 0, agents: ['writer'] }],
      private_accounts: 0,
    };
    expect(await runConnectors(['agents', 'notion'])).toBe(0);
    const out = stripAnsi(stdout);
    expect(lineOf(out, 'writer')).toMatch(/allowed\s+rule set read_only · via Team Notion · not signed in yet: sign in before it can call$/);
    expect(out).toContain(`${ACCOUNT} · not signed in`);
    expect(out).toContain('allowed: every agent granted the profile');
  });

  test('an older server without account data: the grant view, as before', async () => {
    answer = { slug: 'notion', policy_sets: [], agents: [{ agent: 'writer', granted: true, policy_set: null }, { agent: 'support', granted: false, policy_set: null }] };
    expect(await runConnectors(['agents', 'notion'])).toBe(0);
    const out = stripAnsi(stdout);
    expect(lineOf(out, 'writer')).toBe('  writer   base rules');
    expect(lineOf(out, 'support')).toBe('  support  no access');
    expect(out).not.toContain('can call');
  });
});
