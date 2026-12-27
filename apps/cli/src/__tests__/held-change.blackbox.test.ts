import { cliCommand } from './support/cli-command.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';

// Black box: the real `kortix` process against an API that holds an agent's
// config change for a person (Config Volume Plan P4.4). The API answers 202
// with `held: true`, the change request and one sentence. Nothing was saved,
// so the CLI must never print a success line: it prints the change request and
// says nothing was saved yet, and exits 3 (nothing changed).


const PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000000a1';
const SESSION_ID = '5a1e0c0b-0000-4000-8000-0000000000b1';
const ACCOUNT_ID = '5a1e0c0c-0000-4000-8000-0000000000c1';
const CR_ID = '5a1e0c0d-0000-4000-8000-0000000000d1';
/** A held change that adds a trigger the merging caller may not start. */
const TRIGGER_CR_ID = '5a1e0c0d-0000-4000-8000-0000000000d2';
const APP_ID = '5a1e0c0e-0000-4000-8000-0000000000e1';
const AGENT_TOKEN = 'kortix_pat_synthetic_held_change_session';

/** The held answer of the API (`HeldChangeAnswer`, apps/api/src/projects/held-changes.ts), synthetic. */
const HELD = {
  held: true,
  change_request: { cr_id: CR_ID, number: 7, url: `https://kortix.example.test/workspaces/${PROJECT_ID}/review?id=cr%3A${CR_ID}` },
  reason: { code: 'automerge', text: 'The agent may not apply config changes on its own.' },
  message: `Nothing was saved yet: a person must merge change request #7 to apply this change (https://kortix.example.test/workspaces/${PROJECT_ID}/review?id=cr%3A${CR_ID}). The agent may not apply config changes on its own.`,
};
/** The held answer of an API from before 2026-12-07: no `reason`. */
const { reason: _reason, ...HELD_WITHOUT_REASON } = HELD;

/** The merge route's refusal of a held trigger whose agent the merging caller may not run (`buildDenialError`'s body), synthetic. */
const TRIGGER_REFUSAL = 'Change request #8 adds trigger "nightly". It starts the wide agent, which you may not run. Nothing was merged. A person who may run that agent can merge it.';

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let requests: string[] = [];
/** What the default-agent route answers. */
let heldAnswer: Record<string, unknown> = HELD;

/** The API: it knows the session token, and holds every config write. */
function startApi() {
  requests = [];
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${AGENT_TOKEN}`) {
        return Response.json({ error: 'unauthenticated' }, { status: 401 });
      }
      if (url.pathname === '/v1/me') {
        return Response.json({
          user_id: 'user_synthetic',
          email: 'owner@example.test',
          token_context: {
            auth_type: 'pat',
            project_id: PROJECT_ID,
            session_id: SESSION_ID,
            agent: 'worker',
            connectors: [],
            kortix_permissions: ['project.agent.write'],
            kortix_cli: ['project.agent.write'],
          },
          accounts: [{ account_id: ACCOUNT_ID, slug: '5a1e0c0c', name: 'Synthetic', role: 'owner' }],
        });
      }
      if (req.method === 'PUT' && url.pathname === `/v1/workspaces/${PROJECT_ID}/default-agent`) {
        return Response.json({ ok: true, default_agent: 'narrow', ...heldAnswer }, { status: 202 });
      }
      if (req.method === 'PUT' && url.pathname === `/v1/workspaces/${PROJECT_ID}/agents/narrow/scope`) {
        return Response.json(HELD, { status: 202 });
      }
      // The App commands write through the SDK's App client, not the CLI's API client.
      if (req.method === 'GET' && url.pathname === `/v1/workspaces/${PROJECT_ID}`) {
        return Response.json({ project_id: PROJECT_ID, account_id: ACCOUNT_ID, name: 'Synthetic' });
      }
      if (req.method === 'GET' && url.pathname === `/v1/workspaces/${PROJECT_ID}/apps`) {
        return Response.json({ apps: [{ app_id: APP_ID, slug: 'board', name: 'Board' }] });
      }
      if (req.method === 'DELETE' && url.pathname === `/v1/workspaces/${PROJECT_ID}/apps/${APP_ID}`) {
        return Response.json(HELD, { status: 202 });
      }
      // The held change request, and its merge by a caller whose agent and skill scope hides a held path: 404, no path named.
      if (req.method === 'GET' && url.pathname === `/v1/workspaces/${PROJECT_ID}/change-requests/${CR_ID}`) {
        return Response.json({ change_request: { cr_id: CR_ID, number: 7, title: 'synthetic: held', status: 'open', base_ref: 'main', head_ref: `held:${SESSION_ID}` } });
      }
      if (req.method === 'POST' && url.pathname === `/v1/workspaces/${PROJECT_ID}/change-requests/${CR_ID}/merge`) {
        return Response.json({ error: 'File not found. Nothing was merged.', code: 'config_file_not_found' }, { status: 404 });
      }
      // A held change whose new trigger starts an agent the merging caller may not run: 403 agent_not_accessible.
      if (req.method === 'GET' && url.pathname === `/v1/workspaces/${PROJECT_ID}/change-requests/${TRIGGER_CR_ID}`) {
        return Response.json({ change_request: { cr_id: TRIGGER_CR_ID, number: 8, title: 'synthetic: held trigger', status: 'open', base_ref: 'main', head_ref: `held:${SESSION_ID}` } });
      }
      if (req.method === 'POST' && url.pathname === `/v1/workspaces/${PROJECT_ID}/change-requests/${TRIGGER_CR_ID}/merge`) {
        return Response.json(
          { error: true, message: TRIGGER_REFUSAL, status: 403, code: 'agent_not_accessible', action: 'project.trigger.create', workspace_action: 'workspace.trigger.create' },
          { status: 403 },
        );
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
}

function seedWorkspace(apiBase: string): void {
  mkdirSync(join(tmp, '.kortix'), { recursive: true });
  writeFileSync(
    join(tmp, '.kortix', 'link.json'),
    JSON.stringify({ project_id: PROJECT_ID, account_id: ACCOUNT_ID, host: 'cloud', host_url: apiBase, linked_at: '2026-12-05T00:00:00.000Z' }),
  );
  writeFileSync(
    join(tmp, 'config.json'),
    JSON.stringify({ active: 'cloud', hosts: { cloud: { url: apiBase, token: '', user_id: '', user_email: '', account_id: '', logged_in_at: '' } } }),
  );
}

async function runCli(args: string[]) {
  const proc = Bun.spawn({
    cmd: [...cliCommand, ...args],
    cwd: tmp,
    env: {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      KORTIX_NO_UPDATE_CHECK: '1',
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_CONFIG_FILE: join(tmp, 'config.json'),
      KORTIX_API_URL: `http://127.0.0.1:${server!.port}`,
      KORTIX_TOKEN: AGENT_TOKEN,
      KORTIX_PROJECT_ID: PROJECT_ID,
      KORTIX_SESSION_ID: SESSION_ID,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeout = setTimeout(() => proc.kill(), 30_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() =>
    clearTimeout(timeout),
  );
  return { code, stdout, stderr };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-held-change-'));
  heldAnswer = HELD;
  server = startApi();
  seedWorkspace(`http://127.0.0.1:${server.port}`);
});

afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(tmp, { recursive: true, force: true });
});

test('a held default-agent change: exit 3, the change request and "nothing was saved yet", never the success line', async () => {
  const run = await runCli(['agents', 'default', 'narrow']);
  expect(requests).toContain(`PUT /v1/workspaces/${PROJECT_ID}/default-agent`);
  expect(run.code).toBe(3);
  expect(run.stdout).toContain('change request #7');
  expect(run.stdout).toContain('Nothing was saved yet');
  expect(run.stdout).toContain(HELD.change_request.url);
  // Why it waits: the agent relays the reason instead of guessing it.
  expect(run.stdout).toContain('Why: The agent may not apply config changes on its own.');
  expect(`${run.stdout}${run.stderr}`).not.toContain('committed to kortix.yaml');
  expect(`${run.stdout}${run.stderr}`).not.toContain('Default agent →');
});

test('a held answer from an API before the reason (no reason field): exit 3, the change request, no "Why" line', async () => {
  heldAnswer = HELD_WITHOUT_REASON;
  const run = await runCli(['agents', 'default', 'narrow']);
  expect(run.code).toBe(3);
  expect(run.stdout).toContain('change request #7');
  expect(run.stdout).toContain('Nothing was saved yet');
  expect(run.stdout).not.toContain('Why:');
});

test('a held change with --json: exit 3, stdout is the held answer as JSON', async () => {
  const run = await runCli(['agents', 'default', 'narrow', '--json']);
  expect(run.code).toBe(3);
  const parsed = JSON.parse(run.stdout) as Record<string, unknown>;
  expect(parsed).toMatchObject({ held: true, change_request: { cr_id: CR_ID, number: 7 }, message: HELD.message });
});

test('a held App delete (the SDK App client, not the CLI API client): exit 3, the change request, never "deleted"', async () => {
  const run = await runCli(['apps', 'rm', 'board', '--yes']);
  expect(requests).toContain(`DELETE /v1/workspaces/${PROJECT_ID}/apps/${APP_ID}`);
  expect(run.code).toBe(3);
  expect(run.stdout).toContain('change request #7');
  expect(run.stdout).toContain('Nothing was saved yet');
  expect(`${run.stdout}${run.stderr}`).not.toContain('deleted board');
});

test("cr merge of a held change the caller's scope refuses (404 config_file_not_found): exit 1, the API's sentence, never a merge line", async () => {
  const run = await runCli(['cr', 'merge', CR_ID]);
  expect(requests).toContain(`POST /v1/workspaces/${PROJECT_ID}/change-requests/${CR_ID}/merge`);
  expect(run.code).toBe(1);
  expect(run.stderr).toContain('File not found. Nothing was merged.');
  expect(`${run.stdout}${run.stderr}`).not.toContain('Merged');
});

test('cr merge of a held change that adds a trigger whose agent the caller may not run (403 agent_not_accessible): exit 1, the API\'s sentence, never a merge line', async () => {
  const run = await runCli(['cr', 'merge', TRIGGER_CR_ID]);
  expect(requests).toContain(`POST /v1/workspaces/${PROJECT_ID}/change-requests/${TRIGGER_CR_ID}/merge`);
  expect(run.code).toBe(1);
  expect(run.stderr).toContain(TRIGGER_REFUSAL);
  expect(`${run.stdout}${run.stderr}`).not.toContain('Merged');
});

test('a held scope change (another writer, another error path): exit 3, the change request, nothing saved', async () => {
  const run = await runCli(['agents', 'scope', 'narrow', '--secrets', 'all']);
  expect(requests).toContain(`PUT /v1/workspaces/${PROJECT_ID}/agents/narrow/scope`);
  expect(run.code).toBe(3);
  expect(run.stdout).toContain('change request #7');
  expect(run.stdout).toContain('Nothing was saved yet');
});
