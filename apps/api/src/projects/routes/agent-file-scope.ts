// A person's saved file scope for an agent (Drive-style Access Plan A5.5,
// decisions AD25, AD84): which of their own files a new session of the agent
// sees when its create names no `file_scope`. Per person: only the caller's
// own default is read or written, and no one else's sessions change. With
// none saved the rule answers (`ruleFileScope`): none of their files, all of
// them for My Kortix. A session copies the default when it is created, so a
// change here reaches only the sessions started after it. An agent, an API
// key or a service account has no own folder and gets 403. While
// `path_access` is off the routes answer 404.
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { AgentFileScopeInputSchema, AgentFileScopeSchema } from '@kortix/api-contract';
import { auth, errors, json } from '../../openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { readAgentFileDefault, ruleFileScope, writeAgentFileDefault, type AgentFileDefault } from '../../drives/own-file-defaults';
import { normalizeFileScope } from '../../drives/own-files';
import { assertMayRunAgent } from '../lib/agent-access';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { personUserId } from './session-watch';

const Params = z.object({ workspaceId: z.string().uuid(), agentName: z.string().min(1).max(128) });
const ScopeSchema = AgentFileScopeSchema.openapi('AgentFileScope');
const InputSchema = AgentFileScopeInputSchema.openapi('AgentFileScopeInput');

/** What a new session of the agent sees with no choice: the saved default, else the rule (AD84); `updated_at` null: none saved. */
function scopeBody(agentName: string, saved: AgentFileDefault | null) {
  if (saved) return { agent_name: agentName, file_scope: saved.paths, updated_at: saved.updatedAt.toISOString() };
  return { agent_name: agentName, file_scope: ruleFileScope(agentName)?.paths ?? null, updated_at: null };
}

/** The person and the project, or the refusal to send. */
async function resolvePerson(c: Context, projectId: string) {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded || !resolveFeatureFlag(loaded.row.metadata, 'path_access')) {
    return { ok: false as const, response: c.json({ error: 'Not found' }, 404) };
  }
  const userId = personUserId(c, loaded);
  if (!userId) return { ok: false as const, response: c.json({ error: 'Only a person has their own files to choose from' }, 403) };
  await assertProjectCapability(c, userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_START);
  return { ok: true as const, userId, accountId: loaded.row.accountId as string };
}

export function registerAgentFileScopeRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/agents/{agentName}/file-scope', tags: ['sessions'],
    operationId: 'agents.fileScope.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
    'x-kortix-exposure': 'human',
    summary: 'Read which of your files new sessions of an agent see',
    description:
      'What a new session of the agent sees of your own folder when its create chooses nothing: paths relative to your folder, `[]` none of your files, `null` your whole folder. Your saved default, else the default: none of your files, your whole folder for My Kortix (`updated_at: null`: none saved). Only your own default is read.',
    ...auth,
    request: { params: Params },
    responses: { 200: json(ScopeSchema, 'Your saved file scope for the agent'), ...errors(403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, agentName } = c.req.valid('param');
    const person = await resolvePerson(c, projectId);
    if (!person.ok) return person.response;
    return c.json(scopeBody(agentName, await readAgentFileDefault(projectId, person.userId, agentName)), 200);
  });

  projectsApp.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/agents/{agentName}/file-scope', tags: ['sessions'],
    operationId: 'agents.fileScope.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
    'x-kortix-exposure': 'human',
    summary: 'Choose which of your files new sessions of an agent see',
    description:
      'Saves your file scope for the agent: paths relative to your own folder (a picked folder mounts, a picked file arrives as a copy). `null`: your whole folder. `[]`: none of your files. A running session keeps the scope it was created with.',
    ...auth,
    request: { params: Params, body: { required: true, content: { 'application/json': { schema: InputSchema } } } },
    responses: { 200: json(ScopeSchema, 'Your saved file scope for the agent'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, agentName } = c.req.valid('param');
    const person = await resolvePerson(c, projectId);
    if (!person.ok) return person.response;
    await assertMayRunAgent(c, person.accountId, projectId, agentName, PROJECT_ACTIONS.PROJECT_SESSION_START);
    const { file_scope: requested } = c.req.valid('json');
    let paths: string[] | null = null;
    if (requested !== null) {
      const normalized = normalizeFileScope(requested);
      if ('invalid' in normalized) {
        return c.json({ error: `file_scope holds a path that is not inside your folder: ${JSON.stringify(normalized.invalid)}`, code: 'invalid_file_scope' }, 400);
      }
      paths = normalized.paths;
    }
    return c.json(scopeBody(agentName, await writeAgentFileDefault(projectId, person.userId, agentName, paths)), 200);
  });
}
