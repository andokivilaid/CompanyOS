import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// `kortix workspaces region` and `workspaces create --region`, run as the real
// CLI process against a fake API.

const ORIGINAL_ENV = { ...process.env };
const WORKSPACE = 'ws_region';
const REGIONS = [
  { id: 'eu', name: 'Europe' },
  { id: 'us', name: 'United States' },
];

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let requests: Array<{ method: string; path: string; body: unknown }> = [];

function writeConfig(apiBase: string): string {
  const path = join(tmp, 'config.json');
  writeFileSync(
    path,
    JSON.stringify({
      active: 'test',
      hosts: { test: { url: apiBase, token: 'tok_region', user_id: 'user_1', user_email: 'user@example.test', account_id: 'account_1', logged_in_at: '2026-01-01T00:00:00.000Z' } },
    }),
    'utf8',
  );
  return path;
}

/** A fake API. `locked` makes the workspace hold data: a change answers 409. */
function startServer(locked = false): string {
  let region = 'eu';
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = req.method === 'GET' ? undefined : await req.json();
      requests.push({ method: req.method, path: url.pathname, body });
      const view = () => ({ region, regions: REGIONS, can_change: !locked, locked_by: locked ? 'in_use' : null });
      if (url.pathname === `/v1/workspaces/${WORKSPACE}/region` && req.method === 'GET') return Response.json(view());
      if (url.pathname === `/v1/workspaces/${WORKSPACE}/region` && req.method === 'PATCH') {
        const next = (body as { region: string }).region;
        if (locked && next !== region) {
          return Response.json({ error: 'This workspace already has Files or sessions in its region.', code: 'workspace_region_locked' }, { status: 409 });
        }
        region = next;
        return Response.json(view());
      }
      if (url.pathname === '/v1/projects/provision' && req.method === 'POST') {
        return Response.json({ project_id: 'ws_new', account_id: 'account_2', name: (body as { name: string }).name }, { status: 201 });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}`;
}

async function runCli(args: string[], configFile?: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: configFile,
  };
  for (const key of ['KORTIX_API_URL', 'KORTIX_CLI_TOKEN', 'KORTIX_FRONTEND_URL', 'KORTIX_PROJECT_ID', 'KORTIX_WORKSPACE_ID', 'KORTIX_TOKEN', 'BASH_ENV']) delete env[key];
  const proc = Bun.spawn({ cmd: [...cliCommand, ...args], cwd: tmp, env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => proc.kill(), 10_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() =>
    clearTimeout(timeout),
  );
  return { code, stdout, stderr };
}

describe('kortix workspaces region', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kortix-workspaces-region-'));
    process.env = { ...ORIGINAL_ENV };
    requests = [];
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    rmSync(tmp, { recursive: true, force: true });
    process.env = { ...ORIGINAL_ENV };
  });

  test('with no argument it shows the region, the offered regions and whether it can change', async () => {
    const config = writeConfig(startServer());
    const r = await runCli(['workspaces', 'region', '--workspace', WORKSPACE], config);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Region\s+Europe \(eu\)/);
    expect(r.stdout).toMatch(/Offered\s+Europe \(eu\), United States \(us\)/);
    expect(r.stdout).toMatch(/Can change\s+yes/);
  });

  test('us PATCHes the region and --json prints the API view', async () => {
    const config = writeConfig(startServer());
    const r = await runCli(['workspaces', 'region', 'us', '--workspace', WORKSPACE, '--json'], config);
    expect(r.code).toBe(0);
    expect(requests.at(-1)).toEqual({ method: 'PATCH', path: `/v1/workspaces/${WORKSPACE}/region`, body: { region: 'us' } });
    expect(JSON.parse(r.stdout)).toMatchObject({ region: 'us', can_change: true, locked_by: null });
  });

  test('a workspace that holds data shows why it cannot change, and a change exits non-zero with the API message', async () => {
    const config = writeConfig(startServer(true));
    const shown = await runCli(['workspaces', 'region', '--workspace', WORKSPACE], config);
    expect(shown.stdout).toMatch(/Can change\s+no: the workspace already has Files or sessions; contact support@kortix\.com/);
    const r = await runCli(['workspaces', 'region', 'us', '--workspace', WORKSPACE], config);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('already has Files or sessions');
  });

  test('a region other than eu or us exits 2 before any request', async () => {
    const config = writeConfig(startServer());
    const r = await runCli(['workspaces', 'region', 'mars', '--workspace', WORKSPACE], config);
    expect(r.code).toBe(2);
    expect(requests).toEqual([]);
  });

  test('create --region us sends region with the create; a bad --region exits 2', async () => {
    const config = writeConfig(startServer());
    const r = await runCli(['workspaces', 'create', 'Acme US', '--region', 'us'], config);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ws_new');
    expect(requests.at(-1)?.body).toMatchObject({ name: 'Acme US', new_workspace: true, region: 'us' });

    requests = [];
    const bad = await runCli(['workspaces', 'create', 'Acme', '--region', 'mars'], config);
    expect(bad.code).toBe(2);
    expect(requests).toEqual([]);
  });
});
