// GET /v1/workspaces/:workspaceId/agent-directory — the workspace's agents the
// caller can message (flag `channels`). An entry is an agent from kortix.yaml;
// its chat is the caller's DM space with it, opened through `POST /spaces/dm`
// (lib/agent-directory.ts).
import { createRoute, z } from '@hono/zod-openapi';
import { AgentDirectorySchema, AgentPauseInputSchema, AgentPauseResultSchema } from '@kortix/api-contract';
import { PROJECT_ACTIONS } from '../../iam';
import { isMyKortixAgentName } from '@kortix/shared';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { loadProjectAgents } from '../agents';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { hiddenResourcesForRequest } from '../lib/project-resources';
import { agentDirectoryFromAgents, dmSpacesByAgent, pausedAgents, setAgentPaused, stopAgentRuns } from '../lib/agent-directory';

export function registerAgentDirectoryRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/agent-directory',
      operationId: 'agent_directory.list',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'agent',
      tags: ['agents'],
      summary: 'List the agents the caller can message',
      description:
        'The workspace\'s agents a person can message: the `primary: true` agents and the default agent of kortix.yaml, and My Kortix when ' +
        'the workspace runs it. `chat_space_id` is the caller\'s chat with the agent, null until they open it with `POST /spaces/dm`. Flag `channels`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(AgentDirectorySchema, 'The agents'), ...errors(403, 404) },
    }),
    async (c) => {
      const loaded = await loadProjectForUser(c, workspaceIdParam(c)!, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
      if (gate) return gate;
      const [agents, dms, hidden] = await Promise.all([
        loadProjectAgents(loaded.row, { forceRefresh: 'tip-proof' }),
        dmSpacesByAgent(loaded.row.projectId, loaded.userId),
        // An agent the caller may not run is left out, as `GET detail` leaves it out. Flag off: every agent, as before.
        resolveFeatureFlag(loaded.row.metadata, 'path_access')
          ? hiddenResourcesForRequest({ actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row })
          : null,
      ]);
      const directory = agentDirectoryFromAgents(agents, dms, pausedAgents(loaded.row.metadata));
      return c.json({ agents: hidden ? directory.filter((entry) => isMyKortixAgentName(entry.name) || !hidden.agent(entry.name)) : directory }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/agent-directory/{name}/pause',
      operationId: 'agent_directory.pause.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_TRIGGER_UPDATE,
      'x-kortix-exposure': 'agent',
      tags: ['agents'],
      summary: 'Pause or resume an agent',
      description:
        'Body `{ paused }`. A paused agent still gets messages, but no schedule, webhook, event or monitor starts it: an automatic trigger fire of the agent ' +
        'is skipped with reason `agent <name> is paused`. A person firing a trigger by hand still runs it. Pausing also stops every running task of the agent, for every person ' +
        '(`stopped_sessions` counts them). Needs the trigger-update permission. Flag `channels`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), name: z.string() }),
        body: { required: true, content: { 'application/json': { schema: AgentPauseInputSchema } } },
      },
      responses: { 200: json(AgentPauseResultSchema, 'The agent after the change'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c)!;
      const loaded = await loadProjectForUser(c, projectId, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const gate = requireFeatureFlag(c, loaded.row.metadata, 'channels');
      if (gate) return gate;
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_TRIGGER_UPDATE);
      const name = c.req.param('name');
      const agents = await loadProjectAgents(loaded.row, { forceRefresh: 'tip-proof' });
      const known = agentDirectoryFromAgents(agents, new Map()).some((entry) => entry.name === name);
      // An agent outside the caller's agent scope answers as an unknown one. The route acts only on an agent its own read
      // declares, so the read rule (IAM closes it) gives the write rule's answer here, with no second config read. A
      // write (`need`): a config grant opens the agent only at write or above.
      const hidden = known ? await hiddenResourcesForRequest({ actor: loaded.actor, projectId, row: loaded.row, need: 'write' }) : null;
      if (!known || hidden?.agent(name)) return c.json({ error: `No agent "${name}" in this workspace.`, code: 'agent_not_found' }, 404);
      const { paused } = c.req.valid('json');
      const metadata = await setAgentPaused(projectId, name, paused);
      if (metadata === null) return c.json({ error: 'Not found' }, 404);
      // Written first: a trigger that fires while the tasks stop is already held.
      const stopped = paused ? await stopAgentRuns(projectId, name, loaded.userId) : 0;
      const dms = await dmSpacesByAgent(projectId, loaded.userId);
      const agent = agentDirectoryFromAgents(agents, dms, pausedAgents(metadata)).find((entry) => entry.name === name)!;
      return c.json({ agent, stopped_sessions: stopped }, 200);
    },
  );
}
