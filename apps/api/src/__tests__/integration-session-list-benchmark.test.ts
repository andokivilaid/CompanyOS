import { expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';

// Run the same file on both revisions with DB_POOL_MAX=4 and KORTIX_TTL_MEMO_IN_TESTS=1.
// Compare measurements outside CI: scheduler noise should not fail a correctness suite.
test('workspace session list: overlapping sidebar polls', async () => {
  const account = crypto.randomUUID();
  const project = crypto.randomUUID();
  const user = crypto.randomUUID();
  await db.execute(sql`insert into kortix.accounts (account_id, name) values (${account}, 'list-bench')`);
  try {
    await db.execute(sql`insert into kortix.account_members (user_id, account_id, account_role) values (${user}, ${account}, 'owner')`);
    await db.execute(sql`insert into kortix.projects (project_id, account_id, name, repo_url)
      values (${project}, ${account}, 'list-bench', 'https://example.com/bench.git')`);
    await db.execute(sql`insert into kortix.project_sessions
      (session_id, account_id, project_id, branch_name, created_by, visibility, created_at, updated_at)
      select gen_random_uuid(), ${account}, ${project}, 'bench-' || i, ${user}, 'project',
        now() - i * interval '1 minute', now() - i * interval '1 minute' from generate_series(1, 55) i`);
    const token = await createAccountToken({ accountId: account, userId: user, projectId: project, name: 'list-bench' });
    const headers = { Authorization: `Bearer ${token.secretKey}` };
    async function poll() {
      const start = performance.now();
      const response = await app.request(`/v1/workspaces/${project}/sessions?limit=50`, { headers });
      const rows = await response.json();
      const ms = performance.now() - start;
      expect(response.status).toBe(200);
      expect(rows).toHaveLength(50);
      expect(response.headers.get('etag')).toBeTruthy();
      expect(response.headers.get('x-next-cursor')).toBeTruthy();
      const queries = Number(response.headers.get('server-timing')?.match(/db;[^,]*desc="n=(\d+)"/)?.[1]);
      expect(queries).toBeGreaterThan(0);
      return { ms, queries };
    }
    const benchmark = process.env.SESSION_LIST_BENCH === '1';
    if (benchmark) for (let i = 0; i < 3; i++) await poll();
    const samples = [];
    for (let i = 0; i < (benchmark ? 25 : 1); i++) samples.push(...await Promise.all(Array.from({ length: 10 }, poll)));
    if (!benchmark) return;
    const latency = samples.map(s => s.ms).sort((a, b) => a - b);
    const queries = samples.map(s => s.queries).sort((a, b) => a - b);
    const percentile = (values: number[], p: number) => values[Math.ceil(values.length * p) - 1];
    console.log('session-list-benchmark', JSON.stringify({
      requests: samples.length, p50: percentile(latency, 0.5), p95: percentile(latency, 0.95),
      sqlP50: percentile(queries, 0.5), sqlP95: percentile(queries, 0.95),
      sqlMean: queries.reduce((sum, n) => sum + n, 0) / queries.length,
    }));
  } finally {
    await db.execute(sql`delete from kortix.accounts where account_id = ${account}`);
  }
}, 90_000);
