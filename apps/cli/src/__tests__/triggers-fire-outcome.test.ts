import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'fire-proof';
const RUN = 'a0b00000-0000-4000-8000-000000000001';
const SESSION = 'a0b00000-0000-4000-8000-000000000002';
const COMMAND = 'a0b00000-0000-4000-8000-000000000003';
const BASE = `/v1/workspaces/${PROJECT}`;
let folder: string;
let server: ReturnType<typeof Bun.serve>;
let requests: string[];
let fire: Record<string, unknown>;
let outcome: Record<string, unknown>;
let read: (n: number) => Response | Promise<Response>;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'trigger-outcome-'));
  writeFileSync(join(folder, 'kortix.yaml'), 'name: fire-proof\ndefault_agent: default\n');
  requests = [];
  fire = { status: 'fired', session_id: SESSION, command_id: COMMAND, run_id: RUN, deduped: false };
  outcome = { run_id: RUN, slug: 'proof', session_id: SESSION, command_id: COMMAND, outcome: 'running', error: null, cleanup_session_id: null };
  read = () => Response.json(outcome);
  let reads = 0;
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    requests.push(`${req.method} ${path}`);
    if (path === `${BASE}/triggers/proof/fire`) return Response.json(fire, { status: 202 });
    if (path === `${BASE}/triggers/proof/runs/${RUN}/outcome`) return read(++reads);
    if (path === `${BASE}/sessions/${SESSION}`) return Response.json({ session_id: SESSION });
    // Deliberately unrelated shared failures change on every read.
    if (path === `${BASE}/triggers`) return Response.json({ triggers: [{ slug: 'proof', last_status: 'failed', last_error: 'OTHER RUN', last_attempt_at: new Date().toISOString() }], errors: [] });
    return Response.json({ error: 'Not found' }, { status: 404 });
  } });
  writeFileSync(join(folder, 'config.json'), JSON.stringify({ active: 'test', hosts: { test: { url: `http://127.0.0.1:${server.port}`, token: 'synthetic', user_id: 'synthetic', user_email: 'cli@example.test', account_id: PROJECT, logged_in_at: new Date().toISOString() } } }));
});
afterEach(() => { server.stop(true); rmSync(folder, { recursive: true, force: true }); });

async function run(wait = '1s') {
  const env: Record<string, string | undefined> = { ...process.env, KORTIX_CONFIG_FILE: join(folder, 'config.json'), KORTIX_NO_UPDATE_CHECK: '1', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', NO_COLOR: '1' };
  for (const key of ['KORTIX_API_URL', 'KORTIX_TOKEN', 'KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  const start = Date.now();
  const proc = Bun.spawn([...cliCommand, 'triggers', 'fire', 'proof', '--project', PROJECT, '--wait', wait], { cwd: folder, env, stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr, elapsed: Date.now() - start };
}
const deletes = () => requests.filter((r) => r.startsWith('DELETE'));
const reads = () => requests.filter((r) => r.endsWith('/outcome'));

for (const late of [false, true]) test(`matching ${late ? 'late' : 'already-ended'} failure reports its error and cleans only its proven fresh session`, async () => {
  const failed = { ...outcome, outcome: 'failed', error: 'OWN FAILURE', cleanup_session_id: SESSION };
  read = (n) => Response.json(late && n === 1 ? outcome : failed);
  const result = await run('5s');
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('OWN FAILURE');
  expect(deletes()).toEqual([`DELETE ${BASE}/sessions/${SESSION}`]);
  expect(reads()).toHaveLength(late ? 2 : 1);
  expect(result.elapsed).toBeLessThan(4500);
});

test('another run failing never changes this running result or deletes its session', async () => {
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('still running');
  expect(result.stderr).not.toContain('OTHER RUN');
  expect(deletes()).toEqual([]);
  expect(requests).not.toContain(`GET ${BASE}/triggers`);
});

test('matching early success stops after one read', async () => {
  outcome.outcome = 'succeeded';
  const result = await run('5s');
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('succeeded');
  expect(reads()).toHaveLength(1);
  expect(result.elapsed).toBeLessThan(4500);
  expect(deletes()).toEqual([]);
});

for (const field of ['run_id', 'slug', 'session_id', 'command_id']) test(`mismatched ${field} cannot authorize an outcome or cleanup`, async () => {
  outcome = { ...outcome, [field]: 'different', outcome: 'failed', error: 'UNPROVEN', cleanup_session_id: SESSION };
  const result = await run();
  expect(result.stdout).toContain('could not watch');
  expect(result.stderr).not.toContain('UNPROVEN');
  expect(deletes()).toEqual([]);
});

for (const response of [{ status: 'queued' }, { status: 'deduped' }, { deduped: true }]) test(`queued/deduped response ${JSON.stringify(response)} never cleans a session`, async () => {
  fire = { ...fire, ...response };
  outcome = { ...outcome, outcome: 'failed', error: 'OWN FAILURE', cleanup_session_id: SESSION };
  expect((await run()).code).toBe(1);
  expect(deletes()).toEqual([]);
});

for (const status of [403, 404, 503]) test(`unavailable exact outcome (${status}) is unwatched and bounded`, async () => {
  read = () => Response.json({ error: 'Unavailable' }, { status });
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('could not watch');
  expect(result.stdout).not.toContain('succeeded');
  expect(result.elapsed).toBeLessThan(3000);
  expect(deletes()).toEqual([]);
});

test('slow response body cannot outlive the watch deadline', async () => {
  read = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }), { headers: { 'Content-Type': 'application/json' } });
  const result = await run();
  expect(result.stdout).toContain('could not watch');
  expect(result.elapsed).toBeLessThan(3000);
  expect(deletes()).toEqual([]);
});

test('transient read retries and reports exact success', async () => {
  read = (n) => n === 1 ? Response.json({ error: 'Retry' }, { status: 503 }) : Response.json({ ...outcome, outcome: 'succeeded' });
  const result = await run('4s');
  expect(result.stdout).toContain('succeeded');
  expect(reads().length).toBeGreaterThanOrEqual(2);
});

test('missing run ID (old server) cannot infer success or delete', async () => {
  fire.run_id = null;
  const result = await run();
  expect(result.stdout).toContain('could not watch');
  expect(reads()).toHaveLength(0);
  expect(deletes()).toEqual([]);
});

test('unproven time-ordered match is unwatched', async () => {
  outcome.outcome = 'unknown';
  const result = await run();
  expect(result.stdout).toContain('could not watch');
  expect(deletes()).toEqual([]);
});

test('--wait 0 does not read the run or delete anything', async () => {
  outcome = { ...outcome, outcome: 'failed', error: 'OWN FAILURE', cleanup_session_id: SESSION };
  expect((await run('0')).code).toBe(0);
  expect(reads()).toHaveLength(0);
  expect(deletes()).toEqual([]);
});

test('synchronous sessionless App fire returns immediately without watching', async () => {
  fire = { ...fire, session_id: null, command_id: null };
  const result = await run('5s');
  expect(result.code).toBe(0);
  expect(reads()).toHaveLength(0);
  expect(deletes()).toEqual([]);
  expect(result.elapsed).toBeLessThan(3000);
});

test('invalid wait is rejected before any fire', async () => {
  expect((await run('nonsense')).code).toBe(2);
  expect(requests).toEqual([]);
});

for (const missing of ['session_id', 'command_id']) test(`legacy sessionless ${missing} absent is not synchronous completion`, async () => {
  fire.session_id = null;
  delete fire[missing];
  const result = await run();
  expect(reads().length).toBeGreaterThan(0);
  expect(result.stdout).not.toContain('succeeded');
  expect(deletes()).toEqual([]);
});

for (const cleanup of [null, 'different-session']) test(`failed receipt cleanup identity ${cleanup} does not authorize DELETE`, async () => {
  outcome = { ...outcome, outcome: 'failed', error: 'OWN FAILURE', cleanup_session_id: cleanup };
  expect((await run()).code).toBe(1);
  expect(deletes()).toEqual([]);
});

test('missing command identity never authorizes fresh cleanup', async () => {
  delete fire.command_id;
  outcome = { ...outcome, outcome: 'failed', error: 'OWN FAILURE', cleanup_session_id: SESSION };
  await run();
  expect(deletes()).toEqual([]);
});

test('a fired session the caller cannot read is not cleaned up', async () => {
  fire.session_id = 'unreadable-session';
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('could not be read');
  expect(deletes()).toEqual([]);
});

test('an App error is surfaced without watching or cleanup', async () => {
  server.reload({ fetch(req) {
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json({ error: 'Synthetic App refused the request' }, { status: 500 });
  } });
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Synthetic App refused the request');
  expect(reads()).toHaveLength(0);
  expect(deletes()).toEqual([]);
});
