/**
 * `PUT /workspaces/:id/sessions/:sid/agent` (SESS-68): a person switches their
 * session's agent and keeps the conversation. The local profile has no
 * sandbox, so the sessions here are stopped: the switch is stored and applies
 * at the next start (`applied_live: false`). The live runtime swap is the
 * same reload core as `POST …/reload`.
 */
import { mintWireMessageId } from '../fixtures/session-run';
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import { insertSession, openWorld } from '../fixtures/agent-principals';
import { CliSandbox, throwIfCliInfraFailure } from '../fixtures/cli';

const AGENT = '/v1/workspaces/:projectId/sessions/:sessionId/agent';
const SESSION = '/v1/workspaces/:projectId/sessions/:sessionId';
const PROMPTS = '/v1/workspaces/:projectId/sessions/:sessionId/prompts';

const MANIFEST =
  'project:\n  name: ke2e-agent-switch\ndefault_agent: kortix\nagents:\n' +
  '  kortix:\n    kortix_permissions: all\n' +
  '  reviewer:\n    prompt: Review the change.\n';

flow(
  'SESS-68',
  {
    domain: 'sessions',
    routes: [`PUT ${AGENT}`, `GET ${SESSION}`, `POST ${PROMPTS}`, `GET ${PROMPTS}`],
    timeoutMs: 120_000,
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    try {
      await world.writeManifest(MANIFEST, 'ke2e: agent switch');
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      await world.grantRun('kortix', member);
      const owner = world.owner;
      const asMember = ctx.client.as(member);
      const ownSession = await insertSession(world, ctx.P.OWNER.userId!, 'private');
      const memberSession = await insertSession(world, member.userId!, 'private');
      const own = { projectId: project.id, sessionId: ownSession };
      const agentOf = async (params: typeof own, reader = owner) =>
        (await reader.get(SESSION, { params })).status(200).json<{ agent_name: string | null }>().agent_name;

      await ctx.step('the owner switches a stopped session to another declared agent → 200, stored for the next start', async () => {
        // The manifest mirror refreshes on a timer: retry until `reviewer` is declared.
        let switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own });
        for (let attempt = 0; attempt < 15 && switched.statusCode === 400; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own });
        }
        switched.status(200).body().has('$.agent_name', 'reviewer').has('$.previous_agent', 'kortix').has('$.applied_live', false);
        if ((await agentOf(own)) !== 'reviewer') throw new Error('the session does not read back agent_name reviewer');
      });

      await ctx.step('the switch leaves one audit row naming both agents', async () => {
        // The audit queue writes in the background: poll.
        const rows = await waitFor(
          async () =>
            (await world.db.query<{ before: unknown; after: unknown }>(
              `SELECT before, after FROM kortix.audit_events WHERE session_id = $1 AND action = 'SESSION_AGENT_SWITCHED'`,
              [ownSession],
            )).rows,
          { until: (found) => found.length > 0, timeoutMs: 15_000, intervalMs: 250, description: 'the agent switch audit row' },
        );
        if (rows.length !== 1) throw new Error(`${rows.length} audit rows, want 1`);
        const text = JSON.stringify(rows[0]);
        if (!text.includes('"kortix"') || !text.includes('"reviewer"')) throw new Error(`audit row ${text}`);
      });

      await ctx.step('the same agent again → 200, nothing changes', async () => {
        (await owner.put(AGENT, { agent_name: 'reviewer' }, { params: own }))
          .status(200).body().has('$.agent_name', 'reviewer').has('$.previous_agent', 'reviewer').has('$.applied_live', false);
      });

      await ctx.step('an agent the workspace does not declare → 400 AGENT_NOT_DECLARED; no name → 400; the session keeps reviewer', async () => {
        (await owner.put(AGENT, { agent_name: 'no-such-agent' }, { params: own })).status(400).body().has('$.code', 'AGENT_NOT_DECLARED');
        (await owner.put(AGENT, {}, { params: own })).status(400);
        if ((await agentOf(own)) !== 'reviewer') throw new Error('a refused switch changed the session agent');
      });

      await ctx.step('a member may not switch their own session to an agent they were not granted → 403; it keeps kortix', async () => {
        const params = { projectId: project.id, sessionId: memberSession };
        (await asMember.put(AGENT, { agent_name: 'reviewer' }, { params })).status(403);
        if ((await agentOf(params, asMember)) !== 'kortix') throw new Error('a refused switch changed the member session agent');
      });

      await ctx.step('a session whose box runs, wakes or starts but gives no answer → 409 SESSION_BUSY, by PUT and by prompt; it keeps kortix and nothing is queued', async () => {
        const silent = await insertSession(world, ctx.P.OWNER.userId!, 'private');
        const params = { projectId: project.id, sessionId: silent };
        await world.db.query(
          `INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status) VALUES ($1::uuid, $1, $2, $3, 'active')`,
          [silent, world.accountId, project.id],
        );
        const refused = async () => {
          (await owner.put(AGENT, { agent_name: 'reviewer' }, { params })).status(409).body().has('$.code', 'SESSION_BUSY');
          (await owner.post(PROMPTS, promptNaming('reviewer'), { params })).status(409).body().has('$.code', 'SESSION_BUSY');
          const { prompts } = (await owner.get(PROMPTS, { params })).status(200).json<{ prompts: unknown[] }>();
          if (prompts.length !== 0) throw new Error('a refused switch queued its prompt');
          if ((await agentOf(params)) !== 'kortix') throw new Error('a refused switch changed the agent');
        };
        await refused();
        // A wake leaves the row `stopped` until the provider confirms the box.
        await world.db.query(
          `UPDATE kortix.session_sandboxes SET status = 'stopped', metadata = jsonb_build_object(
             'runtimeWakeId', gen_random_uuid(), 'runtimeWakeStartedAt', now(), 'runtimeWakeLeaseExpiresAt', now() + interval '4 minutes') WHERE session_id = $1`,
          [silent],
        );
        await refused();
        // A session that starts a new box has no box row until it is allocated.
        await world.db.query(`DELETE FROM kortix.session_sandboxes WHERE session_id = $1`, [silent]);
        await world.db.query(`UPDATE kortix.project_sessions SET status = 'provisioning' WHERE session_id = $1`, [silent]);
        await refused();
        // The control plane parked it: now the switch is stored for its next start.
        await world.db.query(`UPDATE kortix.project_sessions SET status = 'stopped' WHERE session_id = $1`, [silent]);
        (await owner.put(AGENT, { agent_name: 'reviewer' }, { params })).status(200).body().has('$.applied_live', false);
        if ((await agentOf(params)) !== 'reviewer') throw new Error('a parked session did not take the agent');
      });

      await ctx.step("a member cannot see, so cannot switch, the owner's private session → 404", async () => {
        (await asMember.put(AGENT, { agent_name: 'kortix' }, { params: own })).status(404);
        if ((await agentOf(own)) !== 'reviewer') throw new Error("another person's switch changed the session agent");
      });
    } finally {
      await world.close();
    }
  },
);

/** A prompt as the web, mobile and SDK composers send it: the picked agent rides `overrides.agent`. */
function promptNaming(agent: string | null, text = 'hello') {
  return {
    client_message_id: crypto.randomUUID(),
    message_id: mintWireMessageId(),
    remint_on_delivery: false,
    parts: [{ type: 'text', text }],
    ...(agent ? { overrides: { agent } } : {}),
  };
}

// SESS-72 (KRTX-5912): every client switches an existing session's agent
// through ONE contract. A prompt that names another agent is that switch, not
// a per-message override: the saved agent moves, so a reload and the next
// prompt keep it, and a refused switch queues nothing.
flow(
  'SESS-72',
  {
    domain: 'sessions',
    routes: [`POST ${PROMPTS}`, `GET ${PROMPTS}`, `PUT ${AGENT}`, `GET ${SESSION}`],
    timeoutMs: 120_000,
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    try {
      await world.writeManifest(MANIFEST, 'ke2e: one agent switch');
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      await world.grantRun('kortix', member);
      const owner = world.owner;
      const asMember = ctx.client.as(member);
      const params = (sessionId: string) => ({ projectId: project.id, sessionId });
      const agentOf = async (sessionId: string, reader = owner) =>
        (await reader.get(SESSION, { params: params(sessionId) })).status(200).json<{ agent_name: string | null }>().agent_name;
      const queued = async (sessionId: string, reader = owner) =>
        (await reader.get(PROMPTS, { params: params(sessionId) })).status(200).json<{ prompts: unknown[] }>().prompts.length;

      const probe = await insertSession(world, ctx.P.OWNER.userId!, 'private');
      const conversation = await insertSession(world, ctx.P.OWNER.userId!, 'private');
      const other = await insertSession(world, ctx.P.OWNER.userId!, 'private');
      const memberOwn = await insertSession(world, member.userId!, 'private');

      await ctx.step('the workspace declares reviewer (the manifest mirror refreshes on a timer)', async () => {
        let switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: params(probe) });
        for (let attempt = 0; attempt < 15 && switched.statusCode === 400; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          switched = await owner.put(AGENT, { agent_name: 'reviewer' }, { params: params(probe) });
        }
        switched.status(200);
      });

      await ctx.step('a prompt that names reviewer switches the saved agent → 202; the session reads reviewer, another session keeps kortix', async () => {
        (await owner.post(PROMPTS, promptNaming('reviewer'), { params: params(conversation) })).status([200, 202]);
        if ((await agentOf(conversation)) !== 'reviewer') throw new Error('the prompt ran as a per-message override: the saved agent is not reviewer');
        if ((await agentOf(other)) !== 'kortix') throw new Error('switching one session changed another session');
      });

      await ctx.step('a prompt with no agent keeps reviewer → 202; the session still reads reviewer', async () => {
        (await owner.post(PROMPTS, promptNaming(null, 'and again'), { params: params(conversation) })).status([200, 202]);
        if ((await agentOf(conversation)) !== 'reviewer') throw new Error('a prompt with no pick moved the agent');
      });

      await ctx.step('a switch while prompts wait in the queue → 409 SESSION_BUSY, by PUT and by prompt; nothing new is queued, the session keeps reviewer', async () => {
        const waiting = await queued(conversation);
        if (waiting < 1) throw new Error('no prompt waits in the queue: the ordering check has nothing to hold');
        (await owner.put(AGENT, { agent_name: 'kortix' }, { params: params(conversation) })).status(409).body().has('$.code', 'SESSION_BUSY');
        (await owner.post(PROMPTS, promptNaming('kortix'), { params: params(conversation) })).status(409).body().has('$.code', 'SESSION_BUSY');
        if ((await queued(conversation)) !== waiting) throw new Error('a refused switch queued its prompt');
        if ((await agentOf(conversation)) !== 'reviewer') throw new Error('a refused switch changed the agent');
      });

      await ctx.step('a retry of a prompt already accepted, after another switch and while a message waits → 200 deduped; the session keeps the later agent', async () => {
        const retried = await insertSession(world, ctx.P.OWNER.userId!, 'private');
        const first = promptNaming('reviewer', 'send me once');
        const sent = (await owner.post(PROMPTS, first, { params: params(retried) })).status(202).json<{ prompt_id: string }>();
        // No sandbox runs here: the prompt is marked delivered as the drain would.
        await world.db.query(`UPDATE kortix.session_lifecycle_commands SET status = 'succeeded' WHERE command_id = $1`, [sent.prompt_id]);
        (await owner.put(AGENT, { agent_name: 'kortix' }, { params: params(retried) })).status(200);
        (await owner.post(PROMPTS, first, { params: params(retried) })).status(200).body().has('$.deduped', true).has('$.prompt_id', sent.prompt_id);
        if ((await agentOf(retried)) !== 'kortix') throw new Error('a retry switched the session back');
        (await owner.post(PROMPTS, promptNaming(null), { params: params(retried) })).status(202);
        (await owner.post(PROMPTS, first, { params: params(retried) })).status(200).body().has('$.deduped', true);
        if ((await agentOf(retried)) !== 'kortix') throw new Error('a retry switched a busy session');
      });

      await ctx.step('a switch and a prompt sent at the same instant, ten times → the prompt is taken once, and the saved agent is the one the switch answered', async () => {
        const raced = await insertSession(world, ctx.P.OWNER.userId!, 'private');
        for (let round = 0; round < 10; round += 1) {
          const from = await agentOf(raced);
          const to = from === 'kortix' ? 'reviewer' : 'kortix';
          const message = promptNaming(null, `round ${round}`);
          const [switched, sent] = await Promise.all([
            owner.put(AGENT, { agent_name: to }, { params: params(raced) }),
            owner.post(PROMPTS, message, { params: params(raced) }),
          ]);
          // A message that names no agent is always taken: before the switch, which then refuses, or after it.
          sent.status(202);
          if (switched.statusCode !== 200 && switched.statusCode !== 409) throw new Error(`the switch answered ${switched.statusCode}`);
          if ((await agentOf(raced)) !== (switched.statusCode === 200 ? to : from)) throw new Error('the saved agent is not the one the switch answered');
          await world.db.query(`UPDATE kortix.session_lifecycle_commands SET status = 'succeeded' WHERE session_id = $1`, [raced]);
        }
      });

      await ctx.step('a prompt naming an agent the workspace does not declare → 400 AGENT_NOT_DECLARED; nothing queued, no fallback', async () => {
        (await owner.post(PROMPTS, promptNaming('no-such-agent'), { params: params(other) })).status(400).body().has('$.code', 'AGENT_NOT_DECLARED');
        if ((await queued(other)) !== 0) throw new Error('a refused prompt was queued');
        if ((await agentOf(other)) !== 'kortix') throw new Error('a refused switch changed the agent');
      });

      await ctx.step('a member prompting their own session with an agent they were not granted → 403; nothing queued, it keeps kortix', async () => {
        (await asMember.post(PROMPTS, promptNaming('reviewer'), { params: params(memberOwn) })).status(403);
        if ((await queued(memberOwn, asMember)) !== 0) throw new Error('a refused prompt was queued');
        if ((await agentOf(memberOwn, asMember)) !== 'kortix') throw new Error('a refused switch changed the member session agent');
      });

      await ctx.step('the real CLI reads and switches through the same contract: `kortix sessions agent` → kortix, then reviewer; an undeclared agent → exit 1, unchanged', async () => {
        const cli = new CliSandbox('agent-switch');
        try {
          const login = await cli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-agent') }), { noProject: true, account: team.id });
          if (login.exitCode !== 0) throw new Error(`kortix login exited ${login.exitCode}: ${login.all}`);
          const read = await cli.run(['sessions', 'agent', other, '--project', project.id]);
          throwIfCliInfraFailure(read, 'kortix sessions agent');
          if (read.exitCode !== 0 || read.stdout.trim() !== 'kortix') throw new Error(`kortix sessions agent read: ${read.all}`);
          const switched = await cli.run(['sessions', 'agent', other, 'reviewer', '--project', project.id, '--json']);
          if (switched.exitCode !== 0) throw new Error(`kortix sessions agent switch exited ${switched.exitCode}: ${switched.all}`);
          const body: { agent_name?: unknown; previous_agent?: unknown } = JSON.parse(switched.stdout);
          if (body.agent_name !== 'reviewer' || body.previous_agent !== 'kortix') throw new Error(`switch answered ${switched.stdout}`);
          if ((await agentOf(other)) !== 'reviewer') throw new Error('the CLI switch did not save the agent');
          const refused = await cli.run(['sessions', 'agent', other, 'no-such-agent', '--project', project.id]);
          if (refused.exitCode === 0 || !refused.all.includes('no-such-agent')) throw new Error(`an undeclared agent: ${refused.all}`);
          if ((await agentOf(other)) !== 'reviewer') throw new Error('a refused CLI switch changed the agent');
        } finally {
          cli.dispose();
        }
      });
    } finally {
      await world.close();
    }
  },
);
