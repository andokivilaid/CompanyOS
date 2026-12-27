/**
 * What an agent may do on a connector: the accounts it runs as, each with its
 * rule set (`agent_connector_access`). The agent page's Connectors view and a
 * connector's Agents tab read the same view (`agent-access-view.ts`) and
 * write through the one PUT.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { requestConfigWriter } from '../../middleware/config-writer';
import { auth, errors, json } from '../../openapi';
import { HELD_CHANGE_RESPONSE, heldBodyOf } from '../../projects/surface';
import { workspaceIdParam } from '../../shared/route-params';
import { setAgentConnectorAccess } from '../agent-access';
import { setAgentConnectorAccessInYaml } from '../agent-access-yaml';
import { agentAccessView } from '../agent-access-view';
import { assertAgentFileManager } from '../http-principal';
import { manifestAgentGrantsOf } from '../manifest-policies';
import { isRequestAgentName } from '../request-names';
import type { ConnectorRouterDeps } from '../router';
import { readableRows, unreadAgentRefusal, unreadAgentsOf, unreadOwnSet } from '../unread-agents';
import { OpaqueSchema, ProjectParam, ProjectSlugParam } from './shared';

const AgentParam = z.object({ workspaceId: z.string(), agentName: z.string() });
const AgentSlugParam = z.object({ workspaceId: z.string(), agentName: z.string(), slug: z.string() });
const AccessInputSchema = z
  .object({
    accounts: z
      .array(
        z.object({
          connection_id: z.string().uuid().nullable(),
          policy_set: z.string().min(1).nullable(),
          default: z.boolean().optional(),
        }),
      )
      .max(50),
    // With `path_access` on: when the save leaves the agent no account on the connector, the connector also
    // leaves the agent's `connectors` list in the same version (A7.7). `all_slugs`: every connector of the
    // workspace, to list the others when the list is `all`. Ignored with the flag off.
    revoke: z.object({ all_slugs: z.array(z.string().min(1)).max(500) }).optional(),
  })
  .openapi('AgentConnectorAccessInput');

/**
 * The access view as the caller may read it: with `path_access` on, without
 * the agents whose file is not shared with them, since the view says what
 * that file gives (its connectors, accounts and rule sets). Flag off: every
 * agent.
 */
async function readableAccessView(c: Context, projectId: string, admin: { accountId: string; userId: string }) {
  const [view, unread] = await Promise.all([
    agentAccessView(projectId, admin.accountId, admin.userId),
    unreadAgentsOf(c, projectId, admin),
  ]);
  return (
    view && {
      ...readableRows(view, unread),
      connectors: view.connectors.map((row) => ({ ...row, policy_sets: row.policy_sets.filter((set) => !unreadOwnSet(set, unread)) })),
    }
  );
}

export function registerAgentAccessRoutes(app: OpenAPIHono, deps: ConnectorRouterDeps): void {
  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/agents/{agentName}/access',
      operationId: 'connectors.agent_access.get',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: "One agent's connectors: the accounts it runs as, each with its rule set",
      ...auth,
      request: { params: AgentParam },
      responses: { 200: json(OpaqueSchema, "The agent's connector access"), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const agentName = c.req.param('agentName')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await readableAccessView(c, projectId, admin);
      const agent = view?.agents.find((row) => row.agent === agentName);
      if (!view || !agent) return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
      return c.json({
        agent: agentName,
        connectors: view.connectors.map((connector) => ({ ...connector, ...agent.cells[connector.slug]! })),
      });
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/access',
      operationId: 'connectors.access_view.get',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: 'Every connector × every agent: the accounts each runs as and their rule sets',
      ...auth,
      request: { params: ProjectParam },
      responses: { 200: json(OpaqueSchema, 'The access view'), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await readableAccessView(c, projectId, admin);
      if (!view) return c.json({ error: 'kortix.yaml cannot be read', code: 'manifest_unreadable' }, 404);
      return c.json(view);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/connectors/{slug}/access',
      operationId: 'connectors.access.list',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: "One connector's agents: the accounts each runs as, each with its rule set",
      ...auth,
      request: { params: ProjectSlugParam },
      responses: { 200: json(OpaqueSchema, "The connector's agents"), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const slug = c.req.param('slug')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await readableAccessView(c, projectId, admin);
      const connector = view?.connectors.find((row) => row.slug === slug);
      if (!view || !connector) return c.json({ error: `No connector "${slug}".`, code: 'connector_not_found' }, 404);
      return c.json({ ...connector, agents: view.agents.map(({ agent, cells }) => ({ agent, ...cells[slug]! })) });
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/projects/{workspaceId}/agents/{agentName}/access/{slug}',
      operationId: 'connectors.agent_access.set',
      'x-kortix-action': 'project.agent.write',
      // People only for now: an agent giving accounts would need the grant
      // non-escalation check (iam/agent-grant-ceiling.ts) extended to accounts.
      'x-kortix-exposure': 'human',
      tags: ['connector'],
      summary: 'Set the accounts an agent runs a connector as, each with its rule set; the accounts the caller does not see stay',
      description:
        'With `path_access` on, the agent\'s file holds its accounts and rule sets (`accounts`, `policy_sets` in `agents/<name>.yaml`): this route writes them there. Manage on the file saves (200); a lower level makes it a suggestion (202, the held change); a person who does not see the agent gets 404. 409 `agent_access_in_yaml`: the account\'s name is not unique on the connector, and the file names an account by its name. With the flag on or off, the save keeps every account the caller does not see (another member\'s private account the body does not name), and `[]` removes only the accounts the caller sees; 409 `default_account_not_yours`: such an account is the default and the body marks another, or the save would make it the default.',
      ...auth,
      request: { params: AgentSlugParam, body: { content: { 'application/json': { schema: AccessInputSchema } } } },
      responses: { 200: json(OpaqueSchema, 'Access set'), ...HELD_CHANGE_RESPONSE, ...errors(400, 403, 404, 409, 422, 502, 503) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const agentName = c.req.param('agentName')!;
      const slug = c.req.param('slug')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      // The agent's permission lines (AD13, M4): manage on its file `/Config/agents/<name>.yaml`. `project.agent.write`
      // gives it; with `path_access` on, the person's level on the file decides (A2.11, A7.4).
      const gate = await assertAgentFileManager(c, projectId, agentName);
      if (!gate) return c.json({ error: 'forbidden' }, 403);
      // A person who does not see the agent learns nothing of it: the answer of an agent that does not exist.
      if (gate.level === 'none') return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
      const parsed = AccessInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'invalid body', code: 'invalid_body' }, 400);
      const read = await manifestAgentGrantsOf(projectId);
      if (!read?.grants?.has(agentName)) return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
      // Its file is not shared with the caller: an equal save would answer with the accounts the file names.
      const unread = await unreadAgentRefusal(c, projectId, admin, agentName);
      if (unread) return c.json(unread.body, unread.status);
      // With path_access on, the agent's file holds its access (A1.5): the write is a change of it (A7.4).
      if (resolveFeatureFlag(read.metadata, 'path_access')) {
        // The YAML path writes `agents[agentName]`: a key of Object.prototype (`constructor`, `prototype`) is no agent
        // it writes, the answer of an agent that does not exist. The flag-off database path answers as before.
        if (!isRequestAgentName(agentName)) return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
        const writer = requestConfigWriter(c, admin.accountId);
        const who = await writer();
        if (!who) return c.json({ error: 'forbidden' }, 403);
        const saved = await setAgentConnectorAccessInYaml({
          projectId,
          accountId: admin.accountId,
          agentName,
          slug,
          entries: parsed.data.accounts,
          writer,
          // AD51: the person acting with their full identity gives their own private account. An agent session's
          // change is held for the account's owner by the save.
          giver: who.sessionPrincipal ? undefined : actsAsFullIdentity(who.authType, who.actor) ? { userId: who.actor.userId } : null,
          // AD53: the save keeps the entries this person's access view does not show them.
          saverUserId: admin.userId,
          ...(parsed.data.revoke ? { revoke: { allSlugs: parsed.data.revoke.all_slugs } } : {}),
        });
        if (!saved.ok) {
          // A suggestion (202): the held answer alone, as every config write answers it.
          const held = heldBodyOf(saved);
          if (held) return c.json(held, 202);
          return c.json((saved.body ?? { error: saved.error }) as { error: string; code?: string }, saved.status as 400 | 403 | 404 | 409 | 422 | 502 | 503);
        }
        return c.json({ ok: true, agent: agentName, slug, accounts: saved.entries, ...(parsed.data.revoke ? { revoked: saved.revoked } : {}) }, 200);
      }
      const result = await setAgentConnectorAccess({
        projectId,
        accountId: admin.accountId,
        userId: admin.userId,
        agentName,
        slug,
        entries: parsed.data.accounts,
      });
      if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
      return c.json({ ok: true, agent: agentName, slug, accounts: result.entries }, 200);
    },
  );
}
