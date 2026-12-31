/**
 * The speech of a session's voice call (apps/api/src/voice-live): the relay in
 * the sandbox asks with the session's own credential, `POST /v1/voice/live`.
 * Maps to spec VOICE-1.
 *
 * The local profile has no managed speech and no Google key, so the flow proves
 * who may ask and the answer a call gets then. The token of a workspace Google
 * key is proved by `apps/api/src/voice-live/routes.test.ts`, the call itself by
 * `packages/voice/src/live.test.ts`.
 */
import { flow } from '../core/flow';
import { openFlowDb, seedTurnSession } from '../fixtures/turn-end';

flow(
  'VOICE-1',
  { domain: 'voice', requires: ['database'], routes: ['POST /v1/voice/live'] },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    const person = await team.addMember('member');
    await team.grantProjectRole(project.id, person.userId!, 'member');
    const db = await openFlowDb(ctx.env);
    let session: Awaited<ReturnType<typeof seedTurnSession>> | undefined;
    try {
      session = await seedTurnSession(ctx, db, { projectId: project.id, accountId: team.id, creator: person, visibility: 'private' });
      const { sandbox } = session;

      await ctx.step('ANON → 401', async () => {
        (await ctx.client.as(ctx.P.ANON).post('/v1/voice/live', {})).status(401);
      });

      await ctx.step('a signed-in person (not a session sandbox credential) → 403', async () => {
        (await ctx.client.as(person).post('/v1/voice/live', {})).status(403);
      });

      await ctx.step("the session's credential with no speech set up → 200 unavailable, naming the fix", async () => {
        (await sandbox.post('/v1/voice/live', {}))
          .status(200)
          .body()
          .has('$.engine', 'unavailable')
          .matches('$.message', /Google Gemini API key/);
      });
    } finally {
      await session?.cleanup();
      await db.end();
    }
  },
);
