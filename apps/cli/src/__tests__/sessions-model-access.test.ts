import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const project = '00000000-0000-4000-a000-000000000111';
const session = '11111111-1111-4111-8111-111111111111';
const account = '00000000-0000-4000-a000-000000000222';
const firstWorkspace = '00000000-0000-4000-a000-000000000333';
const firstAccount = '00000000-0000-4000-a000-000000000444';
let root = '';
let server: ReturnType<typeof Bun.serve>;
let requests: string[];
let models: Record<string, unknown>;
let catalogStatus: number;
/** The workspace's kortix.yaml summary (`/detail` config); null answers 404. */
let config: Record<string, unknown> | null;
/** `/billing/account-state` by `account_id`; none answers 404 (billing off). */
let accountStates: Record<string, unknown>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kortix-model-access-'));
  requests = [];
  models = {};
  catalogStatus = 200;
  config = null;
  accountStates = {};
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      requests.push(`${request.method} ${path}`);
      if (path.endsWith('/model-picker')) {
        return Response.json(catalogStatus === 200 ? { models } : { error: 'Unavailable' }, { status: catalogStatus });
      }
      if (path === `/v1/workspaces/${project}/detail`) {
        return config ? Response.json({ project_id: project, config }) : Response.json({ error: 'Not found' }, { status: 404 });
      }
      if (path === `/v1/workspaces/${project}/sessions/${session}`) {
        return Response.json({ session_id: session, project_id: project, status: 'running', metadata: {} });
      }
      if (path === `/v1/workspaces/${project}/sessions`) {
        if (request.method === 'GET') return Response.json([]);
        return Response.json({ error: 'create reached' }, { status: 409 });
      }
      if (path === `/v1/workspaces/${project}`) {
        return Response.json({ project_id: project, account_id: account, dashboard_url: `https://app.example.test/workspaces/${project}`, metadata: { git: { managed: true } } });
      }
      if (path === `/v1/workspaces/${firstWorkspace}`) {
        return Response.json({ project_id: firstWorkspace, account_id: firstAccount, dashboard_url: `https://app.example.test/workspaces/${firstWorkspace}` });
      }
      if (path === '/v1/billing/account-state') {
        const state = accountStates[url.searchParams.get('account_id') ?? ''];
        return state ? Response.json(state) : Response.json({ error: 'Not found' }, { status: 404 });
      }
      return Response.json({ error: 'runtime reached' }, { status: 409 });
    },
  });
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    active: 'test',
    hosts: { test: { url: `http://127.0.0.1:${server.port}`, token: 'synthetic-token', account_id: 'synthetic-account' } },
  }));
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, KORTIX_CONFIG_FILE: join(root, 'config.json'), KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_NO_UPDATE_CHECK: '1', NO_COLOR: '1' };
  for (const key of ['KORTIX_TOKEN', 'KORTIX_API_URL', 'KORTIX_PROJECT_ID', 'BASH_ENV']) delete env[key];
  const child = Bun.spawn([...cliCommand, 'sessions', ...args, '--host', 'test', '--project', project], {
    cwd: root, env, stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

for (const args of [
  ['new', '--prompt', 'Reply pong', '--wait', '--json'],
  ['chat', '--new', '--prompt', 'Reply pong', '--json'],
  ['chat', session, '--prompt', 'Reply ping'],
  ['chat', session, '--prompt', 'Reply ping', '--queue'],
  ['chat', session, '--prompt', 'Reply ping', '--steer'],
]) {
  test(`${args.join(' ')} refuses an empty model catalog before creating or waking a sandbox`, async () => {
    const result = await run(args);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No model connected — connect one to start chatting');
    expect(result.stdout).toBe('');
    expect(requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
  });
}

test('an account that can start the signup trial is told where, in this workspace or its first one', async () => {
  const trial = { days: 7, credits: 500, monthly_usd: 50 };
  accountStates = { [account]: { signup_trial: trial } };
  const here = await run(['new', '--prompt', 'Reply pong', '--json']);
  expect(here.code).toBe(1);
  expect(here.stderr).toContain('No model connected — connect one to start chatting');
  expect(here.stderr).toContain(`7-day free trial of Kortix models (a card is required): https://app.example.test/workspaces/${project}?signup_trial_resume=${account}\n`);

  accountStates = {
    [account]: { signup_trial: null, model_access: { managed: false, requires_provider_key: true }, credits: { free_grant: { eligible: false, claimed_workspace_id: firstWorkspace } } },
    [firstWorkspace]: { signup_trial: trial },
  };
  const elsewhere = await run(['chat', '--new', '--prompt', 'Reply pong']);
  expect(elsewhere.stderr).toContain(`https://app.example.test/workspaces/${firstWorkspace}?signup_trial_resume=${firstAccount}`);

  // A plan with Kortix models is not sent to another workspace for a trial.
  accountStates[account] = { signup_trial: null, model_access: { managed: true, requires_provider_key: false }, credits: { free_grant: { eligible: false, claimed_workspace_id: firstWorkspace } } };
  const paid = await run(['new', '--prompt', 'Reply pong']);
  expect(paid.stderr).toContain('No model connected');
  expect(paid.stderr).not.toContain('free trial');

  accountStates[account] = { signup_trial: null, model_access: { managed: false, requires_provider_key: true }, credits: { free_grant: { eligible: false, claimed_workspace_id: firstWorkspace } } };
  accountStates[firstWorkspace] = { signup_trial: null };
  const used = await run(['new', '--prompt', 'Reply pong']);
  expect(used.stderr).toContain('No model connected');
  expect(used.stderr).not.toContain('free trial');
  expect(requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
});

test('a program agent needs no model: an empty catalog leaves the create to the API, for --agent and for default_agent', async () => {
  config = {
    default_agent: 'runner',
    agents: [{ name: 'runner', path: 'kortix.yaml#agents.runner', run: 'echo program-ran' }, { name: 'writer', path: 'kortix.yaml#agents.writer' }],
  };
  for (const args of [['new', '--agent', 'runner', '--prompt', 'hi', '--json'], ['new', '--prompt', 'hi', '--json']]) {
    requests = [];
    const result = await run(args);
    expect(result.stderr).toContain('create reached');
    expect(requests).toContain(`POST /v1/workspaces/${project}/sessions`);
  }
  // A model agent in the same workspace is still refused before any write.
  requests = [];
  const writer = await run(['new', '--agent', 'writer', '--prompt', 'hi']);
  expect(writer.code).toBe(1);
  expect(writer.stderr).toContain('No model connected');
  expect(requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
});

test('a connected model allows session creation even when hidden from the picker', async () => {
  models = { 'synthetic/model': { enabled: false } };
  const result = await run(['new', '--prompt', 'Reply pong', '--json']);
  expect(result.stderr).toContain('create reached');
  expect(requests).toContain(`POST /v1/workspaces/${project}/sessions`);
});

test('native-provider projects without the gateway keep session creation', async () => {
  catalogStatus = 404;
  const result = await run(['new', '--prompt', 'Reply pong', '--model', 'synthetic/model']);
  expect(result.stderr).toContain('create reached');
  expect(requests).toContain(`POST /v1/workspaces/${project}/sessions`);
});

test('catalog failures are reported, not treated as native-provider projects', async () => {
  catalogStatus = 503;
  const result = await run(['new', '--prompt', 'Reply pong']);
  expect(result.code).toBe(1);
  expect(requests.filter((request) => request.startsWith('POST '))).toEqual([]);
});
