/**
 * What an agent may do on a connector: the accounts it runs as, each with its
 * rule set (`agent_connector_access`). Maps to spec §24 (CONN-AGENT-ACCESS).
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { flow } from '../core/flow';
import { AgentPrincipalsWorld } from '../fixtures/agent-principals';

flow(
  'CONN-AGENT-ACCESS',
  {
    domain: 'connectors',
    requires: ['database'],
    timeoutMs: 180_000,
    routes: [
      'GET /v1/connectors/projects/:projectId/agents/:agentName/access',
      'GET /v1/connectors/projects/:projectId/connectors/:slug/access',
      'GET /v1/connectors/projects/:projectId/access',
      'GET /v1/connectors/workspaces/:workspaceId/access',
      'PUT /v1/connectors/projects/:projectId/agents/:agentName/access/:slug',
      'POST /v1/connectors/projects/:projectId/call',
    ],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project({ managedGit: true });
    const world = await AgentPrincipalsWorld.open(ctx, { accountId: team.id, projectId: project.id });
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const slug = `ke2e-mail-${Date.now().toString(36)}`;
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"sent":true}');
    });
    const port = await new Promise<number>((resolve) =>
      upstream.listen(0, '127.0.0.1', () => resolve((upstream.address() as { port: number }).port)),
    );
    const ids: Record<'sales' | 'support' | 'ops' | 'private', string> = { sales: '', support: '', ops: '', private: '' };
    type Cell = {
      granted: boolean;
      source: string;
      policy_set: string | null;
      accounts: Array<{ connection_id: string; label: string; policy_set: string | null; default: boolean }>;
      runs_as: { connection_id: string; label: string } | null;
      problem: string | null;
    };
    const agentCell = async () => {
      const r = (await owner.get(`/v1/connectors/projects/${project.id}/agents/steward/access`)).status(200);
      const cell = r.json<{ connectors: Array<Cell & { slug: string }> }>().connectors.find((c) => c.slug === slug);
      if (!cell) throw new Error(`${slug} is missing from the agent's access: ${r.text()}`);
      return cell;
    };
    const setAccess = (accounts: unknown[]) =>
      owner.put(`/v1/connectors/projects/${project.id}/agents/steward/access/${slug}`, { accounts });

    try {
      await ctx.step('the manifest declares `steward` with no connectors', async () => {
        await world.writeManifest('project:\n  name: example-org-access\nagents:\n  steward:\n    kortix_permissions: "*"\n    connectors: []\n');
      });

      await ctx.step('a workspace with no `kortix` row (the worker sweep never makes it) still lists `kortix` on the agent page: the read makes the row', async () => {
        await world.db.query(`DELETE FROM kortix.connectors WHERE project_id = $1 AND slug = 'kortix'`, [project.id]);
        const r = (await owner.get(`/v1/connectors/projects/${project.id}/agents/steward/access`)).status(200);
        const kortix = r.json<{ connectors: Array<Cell & { slug: string; built_in: boolean }> }>().connectors.find((c) => c.slug === 'kortix');
        if (!kortix?.built_in || !kortix.granted || kortix.source !== 'built_in') throw new Error(`no kortix cell on the agent page: ${r.text().slice(0, 400)}`);
        const row = await world.db.query(`SELECT 1 FROM kortix.connectors WHERE project_id = $1 AND slug = 'kortix'`, [project.id]);
        if (row.rows.length !== 1) throw new Error(`the read did not make the kortix row: ${row.rows.length} rows`);
      });

      await ctx.step('a mail connector has three workspace accounts, a private one, and a "read only" set that blocks send', async () => {
        const connector = await world.db.query<{ connector_id: string }>(
          `INSERT INTO kortix.connectors (account_id, project_id, slug, name, provider_type, config, status)
           VALUES ($1, $2, $3, 'KE2E Mail', 'openapi', $4::jsonb, 'active') RETURNING connector_id`,
          [team.id, project.id, slug, JSON.stringify({ auth: { type: 'none' } })],
        );
        const connectorId = connector.rows[0]!.connector_id;
        await world.db.query(
          `INSERT INTO kortix.connector_actions (connector_id, path, name, description, input_schema, risk, binding)
           VALUES ($1, 'send', 'send', 'Send a message', '{"type":"object"}'::jsonb, 'write', $2::jsonb)`,
          [connectorId, JSON.stringify({ kind: 'openapi', method: 'POST', path: '/send', server: `http://127.0.0.1:${port}` })],
        );
        await world.db.query(
          `INSERT INTO kortix.connector_policy_sets (connector_id, name, policies) VALUES ($1, 'read_only', $2::jsonb)`,
          [connectorId, JSON.stringify([{ match: 'send', action: 'block' }])],
        );
        for (const [key, label, owner_type, owner_id] of [
          ['sales', 'Sales team', 'project', null],
          ['support', 'Support inbox', 'project', null],
          ['ops', 'Ops inbox', 'project', null],
          ['private', 'Member inbox', 'member', randomUUID()],
        ] as const) {
          const row = await world.db.query<{ connection_id: string }>(
            `INSERT INTO kortix.connector_connections (account_id, project_id, connector_id, owner_type, owner_id, label, status, is_default, metadata)
             VALUES ($1, $2, $3, $4, $5, $6, 'active', false, '{}'::jsonb) RETURNING connection_id`,
            [team.id, project.id, connectorId, owner_type, owner_id, label],
          );
          ids[key] = row.rows[0]!.connection_id;
        }
      });

      const steward = await world.mintAgentSession({ agent: 'steward', launcher: ctx.P.OWNER });
      const call = (account?: string) =>
        steward.client.post('/v1/connectors/projects/:projectId/call', { connector: slug, action: 'send', args: {}, ...(account ? { account } : {}) }, { params });

      await ctx.step('before any access: the agent page reads "not granted", and the agent cannot call it', async () => {
        const cell = await agentCell();
        if (cell.granted || cell.source !== 'none') throw new Error(`before access: ${JSON.stringify(cell)}`);
        const r = await call();
        if (r.statusCode === 200) throw new Error(`an agent with no access ran the call: ${r.text()}`);
      });

      await ctx.step('the owner gives steward Sales team (default, base rules) and Support inbox (read only) → 200', async () => {
        (await setAccess([
          { connection_id: ids.sales, policy_set: null, default: true },
          { connection_id: ids.support, policy_set: 'read_only' },
        ])).status(200).body().has('$.ok', true);
      });

      await ctx.step('the agent page, the connector page and the workspace view read the same rows: two accounts, each with its rule set, runs as Sales team', async () => {
        const cell = await agentCell();
        const rows = cell.accounts.map((a) => `${a.label}:${a.policy_set ?? 'base'}:${a.default}`).join(',');
        if (cell.source !== 'access' || rows !== 'Sales team:base:true,Support inbox:read_only:false' || cell.runs_as?.label !== 'Sales team' || cell.problem !== null) {
          throw new Error(`agent view: ${JSON.stringify(cell)}`);
        }
        const r = (await owner.get(`/v1/connectors/projects/${project.id}/connectors/${slug}/access`)).status(200);
        const mirrored = r.json<{ agents: Array<Cell & { agent: string }> }>().agents.find((a) => a.agent === 'steward');
        if (JSON.stringify(mirrored?.accounts) !== JSON.stringify(cell.accounts)) throw new Error(`connector view differs: ${r.text()}`);
        // The workspace-wide view (Settings › Connectors), under both route names, reads the same cell.
        for (const base of ['projects', 'workspaces']) {
          const all = (await owner.get(`/v1/connectors/${base}/${project.id}/access`)).status(200);
          const row = all.json<{ agents: Array<{ agent: string; cells: Record<string, Cell> }> }>().agents.find((a) => a.agent === 'steward');
          if (JSON.stringify(row?.cells?.[slug]?.accounts) !== JSON.stringify(cell.accounts)) throw new Error(`workspace view (${base}) differs: ${all.text().slice(0, 400)}`);
        }
      });

      await ctx.step('a call naming no account runs as Sales team under the base rules → 200, the echo names Sales team', async () => {
        const r = (await call()).status(200);
        r.body().has('$.account.label', 'Sales team');
      });

      await ctx.step('a call as Support inbox runs under "read only" → 403 policy_block; nothing reached the account', async () => {
        (await call('Support inbox')).status(403).body().has('$.reason', 'policy_block');
      });

      await ctx.step('a call as Ops inbox, an account steward was not given → refused, never substituted', async () => {
        const r = await call('Ops inbox');
        if (r.statusCode === 200) throw new Error(`a call ran as an account that was not given: ${r.text()}`);
      });

      await ctx.step("the owner cannot give a member's private account → 403 account_owner_only; nothing changed", async () => {
        (await setAccess([{ connection_id: ids.private, policy_set: null }])).status(403).body().has('$.code', 'account_owner_only');
        if ((await agentCell()).accounts.length !== 2) throw new Error('a refused write changed the access');
      });

      await ctx.step('a rule set the connector lacks → 400 policy_set_missing', async () => {
        (await setAccess([{ connection_id: ids.sales, policy_set: 'nope' }])).status(400).body().has('$.code', 'policy_set_missing');
      });

      await ctx.step('an empty list returns steward to kortix.yaml (no connectors): not granted again', async () => {
        (await setAccess([])).status(200);
        if ((await agentCell()).granted) throw new Error('access survived an empty list');
        if ((await call()).statusCode === 200) throw new Error('the call still ran after access was removed');
      });
    } finally {
      upstream.close();
      await world.close();
    }
  },
);
