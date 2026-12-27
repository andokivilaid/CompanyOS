/**
 * The computer link (apps/api/src/computer-link): a private session asks for
 * its person's computer with its own sandbox credential, `POST /v1/computer/link`.
 * Wire contract: packages/api-contract/src/computer-link.ts. Maps to spec TUN-10.
 *
 * The local profile has no running computer agent, so the flow proves the
 * refusals a session meets before any computer answers. The pick, the
 * `computer.link` relay and the agent error mapping are proved by
 * `apps/api/src/computer-link/routes.test.ts`; the computer's socket on
 * `/kortix/link` by `apps/api/src/sandbox-proxy/ws-proxy-computer-link.test.ts`.
 */
import { flow } from '../core/flow';
import { openFlowDb, seedTurnSession } from '../fixtures/turn-end';

const TICKET = 'dGlja2V0LWZvci10aGUtY29tcHV0ZXItbGluay10ZXN';

flow(
  'TUN-10',
  {
    domain: 'tunnel',
    requires: ['database'],
    routes: ['POST /v1/computer/link'],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    const person = await team.addMember('member');
    await team.grantProjectRole(project.id, person.userId!, 'member');
    const db = await openFlowDb(ctx.env);
    const sessions: Array<{ cleanup: () => Promise<void> }> = [];
    try {
      const shared = await seedTurnSession(ctx, db, { projectId: project.id, accountId: team.id, creator: person, visibility: 'project' });
      sessions.push(shared);
      const own = await seedTurnSession(ctx, db, { projectId: project.id, accountId: team.id, creator: person, visibility: 'private' });
      sessions.push(own);

      await ctx.step('ANON → 401', async () => {
        (await ctx.client.as(ctx.P.ANON).post('/v1/computer/link', { ticket: TICKET })).status(401);
      });

      await ctx.step('a signed-in person (not a session sandbox credential) → 403, no answer', async () => {
        (await ctx.client.as(person).post('/v1/computer/link', { ticket: TICKET })).status(403);
      });

      await ctx.step('a ticket that is not 32 base64url bytes, or none → 400', async () => {
        (await own.sandbox.post('/v1/computer/link', { ticket: 'short' })).status(400);
        (await own.sandbox.post('/v1/computer/link', {})).status(400);
      });

      await ctx.step("a shared session's credential → 200 unavailable not_private, with the fix", async () => {
        (await shared.sandbox.post('/v1/computer/link', { ticket: TICKET }))
          .status(200)
          .body()
          .has('$.status', 'unavailable')
          .has('$.reason', 'not_private')
          .matches('$.message', /Open a private session/);
      });

      await ctx.step("the person's private session with no computer → 200 unavailable no_computer, linking the Computer settings", async () => {
        (await own.sandbox.post('/v1/computer/link', { ticket: TICKET }))
          .status(200)
          .body()
          .has('$.status', 'unavailable')
          .has('$.reason', 'no_computer')
          .matches('$.message', new RegExp(`/workspaces/${project.id}/settings/computer$`));
      });
    } finally {
      for (const session of sessions) await session.cleanup();
      await db.end();
    }
  },
);
