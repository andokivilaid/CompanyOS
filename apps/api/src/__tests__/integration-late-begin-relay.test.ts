/** Real PostgreSQL, sandbox authentication, journal and Pi; only inference and push delivery are local doubles. */
import { expect, mock, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { accountMembers } from '@kortix/db';
import { insertIntoView } from './helpers/compat-views';
import { resolve } from 'node:path';
import { z } from 'zod';
import { db } from '../shared/db';
import { seedProject } from './helpers/integration-fixtures';
import { createAccountToken } from '../repositories/account-tokens';

let completions = 0;
let notified = Promise.withResolvers<void>();
const push = await import('../notifications/session-push');
mock.module('../notifications/session-push', () => ({ ...push, notifySessionEvent: async () => { completions++; notified.resolve(); } }));
const { app } = await import('../index');

for (const mode of ['ordered', 'late', 'lost-response']) {
  test(`a Pi turn ends exactly once after ${mode} begin adoption`, async () => {
    completions = 0;
    notified = Promise.withResolvers<void>();
    const project = await seedProject('late-begin-relay');
    const sessionId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await db.execute(sql`INSERT INTO auth.users (id, email) VALUES (${userId}::uuid, ${`synthetic-${userId}@example.test`})`);
    await insertIntoView(db, accountMembers, { userId, accountId: project.account_id, accountRole: 'owner' });
    await db.execute(sql`INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, agent_name, status, metadata)
      VALUES (${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid, ${sessionId}, 'default', 'running', '{"title":"Synthetic turn"}'::jsonb)`);
    await db.execute(sql`INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status, metadata)
      VALUES (${sessionId}::uuid, ${sessionId}, ${project.account_id}::uuid, ${project.project_id}::uuid, 'active', '{}'::jsonb)`);
    const credential = await createAccountToken({ sessionId, projectId: project.project_id, accountId: project.account_id, userId, name: 'Local relay fixture' });
    const release = Promise.withResolvers<void>();
    const outcomes: string[] = [];
    let beginCount = 0;
    const beginOutcomes: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0, idleTimeout: 0,
      async fetch(request) {
        expect(request.headers.get('authorization')).toBe(`Bearer ${credential.secretKey}`);
        const body = request.url.endsWith('/turn-stream') ? await request.clone().json() as { kind?: string } : null;
        if (body?.kind === 'turn_begin') {
          beginCount++;
          if (mode !== 'ordered') await release.promise;
        }
        const response = await app.fetch(request);
        expect(response.status, await response.clone().text()).toBe(200);
        if (body?.kind === 'turn_begin') {
          const result = await response.clone().json() as { outcome: string };
          beginOutcomes.push(result.outcome);
          // Adoption committed, but the daemon cannot see its acknowledgement.
          if (mode === 'lost-response' && beginCount === 1) return new Response('upstream response lost', { status: 502 });
        }
        if (body?.kind === 'end') {
          const result = await response.clone().json() as { turn_completion: { outcome: string } };
          outcomes.push(result.turn_completion.outcome);
          release.resolve();
        }
        return response;
      },
    });
    const process = Bun.spawn(['bun', 'run', '--tsconfig-override', 'tsconfig.json', 'src/__tests__/helpers/late-begin-process.ts'], {
      cwd: resolve(import.meta.dir, '../../../kortix-sandbox-agent-server'),
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    process.stdin.write(JSON.stringify({ apiUrl: `http://127.0.0.1:${server.port}`, projectId: project.project_id, sessionId, token: credential.secretKey }));
    process.stdin.end();
    try {
      const [stdout, stderr, exit] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
      expect(exit, stderr).toBe(0);
      const result = z.object({ complete: z.literal(true), settled: z.boolean(), messageId: z.string(), rootId: z.string() }).parse(
        stdout.split('\n').map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((row) => row?.complete),
      );
      expect(result?.settled).toBe(true);
      expect(beginCount).toBe(mode === 'lost-response' ? 2 : 1);
      expect(beginOutcomes).toEqual(mode === 'lost-response' ? ['adopted', 'known_message'] : ['adopted']);
      const turns = await db.execute(sql`SELECT message_id, state FROM kortix.session_turns WHERE session_id = ${sessionId}`);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ message_id: result.messageId, state: 'ended' });
      expect(outcomes).toEqual(mode === 'ordered' ? ['closed'] : ['no_active_turn', 'closed']);
      const replies = await db.execute(sql`SELECT message_id FROM kortix.session_log_messages WHERE session_id = ${sessionId} AND role = 'assistant' AND deleted_at IS NULL`);
      expect(replies).toHaveLength(1);
      // A repeated callback uses the normal API idempotency guard; it cannot close or notify twice.
      const replay = await app.request(`/v1/workspaces/${project.project_id}/turn-stream`, {
        method: 'POST', headers: { authorization: `Bearer ${credential.secretKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, kind: 'end', runtime_session_id: result.rootId, turn_message_id: result.messageId, status: 'idle' }),
      });
      expect(replay.status).toBe(200);
      expect((await replay.json()).turn_completion.outcome).toBe('already_closed');
      await notified.promise;
      expect(completions).toBe(1);
    } finally {
      release.resolve();
      process.kill();
      server.stop(true);
    }
  }, 20_000);
}
