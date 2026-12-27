import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_TEMPLATES } from './app-templates';

// The connector template's server.js, run as the real process an App runs:
// run(input, account, caller) receives the caller Kortix signed into
// x-kortix-app-viewer, and nothing when the header is forged or absent.

const SECRET = 's'.repeat(64);
const PORT = 38000 + Math.floor(Math.random() * 1000);
let dir = '';
let server: ReturnType<typeof Bun.spawn> | null = null;

function signed(payload: Record<string, unknown>, secret = SECRET): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update('kortix-app-viewer:v1\0').update(body).digest('base64url');
  return `${body}.${sig}`;
}

const now = () => Math.floor(Date.now() / 1000);
const VIEWER = {
  v: 1, appId: 'app-1', userId: 'person-1', email: 'p@example.test', name: 'Pat', groupIds: [], groups: ['Sales'], role: 'member',
  accountId: 'acct-1', accessMode: 'project',
  agent: { serviceAccountId: 'sa-1', name: 'outreach', sessionId: 'sess-1' },
  approval: { executionId: 'exec-1', approvedBy: 'person-1' },
};

async function call(headers: Record<string, string>) {
  const res = await fetch(`http://127.0.0.1:${PORT}/kortix/actions/whoami`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ input: {}, account: {} }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { caller: unknown };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'connector-template-'));
  const files = APP_TEMPLATES.connector!.files!('sales');
  writeFileSync(join(dir, 'server.js'), files['apps/sales/server.js']!);
  writeFileSync(join(dir, 'connector.js'), `module.exports = { events: [], actions: {
    whoami: { title: 'Who', description: 'Echo the caller', risk: 'read', input_schema: { type: 'object' },
      run: async function (input, account, caller) { return { caller: caller }; } } } };`);
  server = Bun.spawn(['node', join(dir, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), KORTIX_APP_VIEWER_SECRET: SECRET },
    stdout: 'ignore', stderr: 'ignore',
  });
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await Bun.sleep(20);
  }
  throw new Error('the connector server did not start');
});

afterAll(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

test('an action gets the person, the agent acting for them and the approval Kortix signed', async () => {
  const { caller } = await call({ 'x-kortix-app-viewer': signed({ ...VIEWER, iat: now(), exp: now() + 300 }) });
  expect(caller).toEqual({
    userId: 'person-1', email: 'p@example.test', name: 'Pat', role: 'member', groups: ['Sales'],
    agent: { serviceAccountId: 'sa-1', name: 'outreach', sessionId: 'sess-1' },
    approval: { executionId: 'exec-1', approvedBy: 'person-1' },
  });
});

test('a forged, expired or missing caller is null', async () => {
  expect((await call({ 'x-kortix-app-viewer': signed({ ...VIEWER, iat: now(), exp: now() + 300 }, 'x'.repeat(64)) })).caller).toBeNull();
  expect((await call({ 'x-kortix-app-viewer': signed({ ...VIEWER, iat: now() - 600, exp: now() - 300 }) })).caller).toBeNull();
  expect((await call({})).caller).toBeNull();
});
