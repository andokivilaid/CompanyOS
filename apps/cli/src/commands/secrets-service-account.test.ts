import { cliCommand } from '../__tests__/support/cli-command.ts';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pid = '11111111-1111-4111-8111-111111111111';

test('create-service-account posts metadata only and prints only the receipt', async () => {
  let denied = false;
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const server = Bun.serve({ port: 0, fetch: async (request) => {
    if (request.method === 'GET') return Response.json({ user_id: 'synthetic-user' });
    calls.push({ path: new URL(request.url).pathname, method: request.method, body: await request.json() });
    if (denied) return Response.json({ detail: 'Permission denied' }, { status: 403 });
    return Response.json({ service_account_id: 'sa-1', secret_name: 'BOT_TOKEN' });
  } });
  const home = mkdtempSync(join(tmpdir(), 'kortix-sa-'));
  const run = async (args: string[]) => {
    const child = Bun.spawn([...cliCommand, 'secrets', ...args], {
      cwd: home, stdout: 'pipe', stderr: 'pipe', env: {
        PATH: process.env.PATH ?? '', HOME: home, CI: '1', NO_COLOR: '1',
        KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_CONFIG_FILE: join(home, 'config.json'),
        KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
        KORTIX_DEFAULT_API_BASE: `http://127.0.0.1:${server.port}`,
        KORTIX_TOKEN: 'kortix_pat_synthetic', KORTIX_PROJECT_ID: pid,
      },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };
  try {
    const result = await run(['create-service-account', 'BOT_TOKEN', '--name', 'bot', '--role', 'member', '--description', 'Automation', '--json']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ service_account_id: 'sa-1', secret_name: 'BOT_TOKEN' });
    expect(calls).toEqual([{ path: `/v1/projects/${pid}/secrets/service-account`, method: 'POST', body: { secret_name: 'BOT_TOKEN', name: 'bot', role: 'member', description: 'Automation' } }]);
    calls.length = 0;
    const plain = await run(['create-service-account', 'BOT_TOKEN', '--name', 'bot', '--role', 'member']);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain('sa-1');
    expect(plain.out).toContain('BOT_TOKEN');
    expect(calls[0]?.body).toEqual({ secret_name: 'BOT_TOKEN', name: 'bot', role: 'member' });
    denied = true;
    const refused = await run(['create-service-account', 'BOT_TOKEN', '--name', 'bot', '--role', 'member', '--json']);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toBe('');
    expect(refused.err).toContain('Permission denied');
    calls.length = 0;
    for (const args of [[], ['BOT_TOKEN'], ['BOT_TOKEN', '--name', 'bot'], ['BOT_TOKEN', '--name', 'bot', '--role', 'owner'], ['bad/name', '--name', 'bot', '--role', 'member'], ['BOT_TOKEN', '--name', 'bot', '--role', 'member', '--token', 'forbidden']]) {
      expect((await run(['create-service-account', ...args])).code).not.toBe(0);
    }
    expect(calls).toEqual([]);
    const help = await run(['create-service-account', '--help']);
    expect(help.out).toContain('create-service-account');
    expect(help.out).toContain('--role member');
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
