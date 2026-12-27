import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// An agent ran `kortix sessions chat $KORTIX_SESSION_ID --queue --prompt …`
// from a clone linked to ANOTHER workspace (git config `kortix.workspace`).
// The CLI took the workspace from the link and sent the session token there:
// the API refused it (`token-project-scope:cross-project`), and the agent could
// not queue a prompt into its own session. The box's own session always lives
// in the box's own workspace (`KORTIX_PROJECT_ID`), whatever checkout the
// command runs in.
//
// The real CLI process against a fixture API that refuses the session token
// outside its own workspace, as production does.

const SESSION_PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000000a1';
const LINKED_PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000000b2';
const SESSION_ID = '5a1e0c0a-0000-4000-8000-0000000000c3';
const OTHER_SESSION_ID = '5a1e0c0a-0000-4000-8000-0000000000d4';
const SESSION_TOKEN = 'kortix_pat_session_scoped';

let tmp: string;
let server: ReturnType<typeof Bun.serve>;
let requests: Array<{ method: string; path: string }> = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-own-session-'));
  requests = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname });
      const own = `/v1/workspaces/${SESSION_PROJECT_ID}`;
      if (!url.pathname.startsWith(`${own}/`) && url.pathname.startsWith('/v1/workspaces/')) {
        return Response.json({ error: 'cross-project', check: 'token-project-scope:cross-project' }, { status: 403 });
      }
      if (url.pathname === `${own}/sessions/${SESSION_ID}`) {
        return Response.json({ session_id: SESSION_ID, project_id: SESSION_PROJECT_ID, status: 'running' });
      }
      if (url.pathname === `${own}/model-picker`) return Response.json({ models: { 'kortix/test': {} } });
      if (req.method === 'POST' && url.pathname === `${own}/sessions/${SESSION_ID}/prompts`) {
        return Response.json({ prompt_id: 'p_1', state: 'queued', deduped: false });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  // A clone linked to another workspace, as `kortix workspaces link` leaves it.
  Bun.spawnSync(['git', 'init', '-q'], { cwd: tmp });
  Bun.spawnSync(['git', 'config', 'kortix.workspace', LINKED_PROJECT_ID], { cwd: tmp });
  writeFileSync(join(tmp, 'config.json'), JSON.stringify({ hosts: {} }));
});

afterEach(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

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
      // What the platform injects into a running session.
      KORTIX_API_URL: `http://127.0.0.1:${server.port}`,
      KORTIX_TOKEN: SESSION_TOKEN,
      KORTIX_PROJECT_ID: SESSION_PROJECT_ID,
      KORTIX_SESSION_ID: SESSION_ID,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeout = setTimeout(() => proc.kill(), 30_000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr };
}

test("sessions chat --queue to the box's own session uses the box's workspace, not the linked clone's", async () => {
  const run = await runCli(['sessions', 'chat', SESSION_ID, '--queue', '--prompt', '/testcmd arg', '--json']);
  expect(run.stderr).not.toContain('cross-project');
  expect(run.code).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ prompt_id: 'p_1' });
  expect(requests.some((r) => r.path.includes(LINKED_PROJECT_ID))).toBe(false);
  expect(requests).toContainEqual({ method: 'POST', path: `/v1/workspaces/${SESSION_PROJECT_ID}/sessions/${SESSION_ID}/prompts` });
});

test('another session id still resolves through the linked clone (the link stays the most specific binding)', async () => {
  const run = await runCli(['sessions', 'chat', OTHER_SESSION_ID, '--queue', '--prompt', 'hello', '--json']);
  expect(run.code).not.toBe(0);
  expect(requests.some((r) => r.path === `/v1/workspaces/${LINKED_PROJECT_ID}/sessions/${OTHER_SESSION_ID}`)).toBe(true);
});
