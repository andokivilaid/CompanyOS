// GET /v1/projects/:projectId/agents/:agentName/capabilities: every tool,
// skill and extension a session of the agent can have, with its description
// (`../lib/agent-capabilities.ts`). The agent page draws its switches from
// it; the agent's grants in kortix.yaml decide which ones are on.

import { createRoute, z } from '@hono/zod-openapi';
import type { ManifestOrigins } from '@kortix/manifest-schema';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { REGISTERED_FILE } from '../../iam/path-access';
import { auth, errors, json } from '../../openapi';
import { listManagedSkills } from '../../skills/catalog';
import { agentNotDeclaredError } from '../agents';
import { readProjectSkillDescriptions } from '../git';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { buildAgentCapabilities } from '../lib/agent-capabilities';
import { agentConfigNotShared } from '../lib/agent-config-access';
import { projectsApp } from '../lib/app';
import { hiddenResourcesForRequest, type ReadScope, skillSlugFromPath } from '../lib/project-resources';
import { featureFlagsEnvValue } from '../lib/feature-flag-env';
import { configReaderAt, rethrowConfigVolumeUnavailable } from '../config-source';
import { enabledBuiltinAgentKey, projectBuiltinAgents } from '../lib/my-kortix-agent';

const ToolSchema = z.object({
  id: z.string(),
  group: z.enum(['workspace', 'interaction', 'kortix', 'project']),
  description: z.string().nullable(),
  aliases: z.array(z.string()),
  source: z.string().nullable(),
});
const SkillSchema = z.object({
  id: z.string(),
  group: z.enum(['builtin', 'project']),
  description: z.string().nullable(),
  feature_flag: z.string().nullable(),
  available: z.boolean(),
});
const ExtensionSchema = z.object({
  id: z.string(),
  group: z.enum(['platform', 'project']),
  description: z.string().nullable(),
  required: z.boolean(),
  controlled_by: z.string().nullable(),
});
const CapabilitiesSchema = z.object({
  agent: z.string(),
  schema_version: z.number(),
  tools: z.array(ToolSchema),
  skills: z.array(SkillSchema),
  extensions: z.array(ExtensionSchema),
});

const ProjectCapabilitiesSchema = CapabilitiesSchema.omit({ agent: true });

/**
 * `manifest` without the registry entries the caller may not see: a skill by
 * its folder's slug, as the grant store keys it, and its `SKILL.md`; a tool
 * and an extension by the file that declares it (`origins`, the import
 * resolver's; `root` with no import) and the workspace file it runs.
 */
function withoutHiddenEntries(manifest: Record<string, unknown>, hidden: ReadScope, root: string, origins?: ManifestOrigins): Record<string, unknown> {
  const visible = (key: 'skills' | 'tools' | 'extensions', shown: (name: string, entry: unknown) => boolean) => {
    const map = manifest[key];
    return map && typeof map === 'object' && !Array.isArray(map) ? { [key]: Object.fromEntries(Object.entries(map).filter(([name, entry]) => shown(name, entry))) } : {};
  };
  const readable = (key: 'tools' | 'extensions', kind: 'tool' | 'extension') => (name: string, entry: unknown) => {
    const declared = origins?.[key];
    const files = [declared && Object.hasOwn(declared, name) ? declared[name]! : root, REGISTERED_FILE[kind](entry)];
    return !files.some((file) => file !== null && hidden.entry(file));
  };
  return {
    ...manifest,
    ...visible('skills', (name, folder) => {
      const file = `${String(folder)}/SKILL.md`;
      return !hidden.skill(skillSlugFromPath(file) ?? name, file);
    }),
    ...visible('tools', readable('tools', 'tool')),
    ...visible('extensions', readable('extensions', 'extension')),
  };
}

/** The project's catalog: every tool, skill and extension any of its agents can be given. */
async function projectCatalog(c: Parameters<typeof loadProjectForUser>[0], projectId: string, agentName: string | null) {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { error: { body: { error: 'Not found' }, status: 404 as const } };
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_AGENT_READ);

  // The config volume head of a workspace served from it, else git (`configReaderAt`).
  const reader = await configReaderAt(loaded.row, loaded.row.defaultBranch, { gitAuth: 'eager' });
  // `rethrowReadErrors`: a failed read throws, so only a repository with
  // no kortix.yaml reads as null. That repository (a linked repo before setup)
  // still has the built-in catalog: Customize › Skills lists it instead of an error.
  // A config volume that is down answers 503 (http-errors.ts), not "no readable kortix.yaml".
  const manifest = await reader.readServedManifest({ rethrowReadErrors: true }).catch((err: unknown) => {
    rethrowConfigVolumeUnavailable(err);
    return undefined;
  });
  if (manifest === undefined) {
    return { error: { body: { error: 'The project has no readable kortix.yaml.', code: 'manifest_read' }, status: 400 as const } };
  }
  if (manifest === null && agentName !== null) {
    return { error: { body: { error: `No agent "${agentName}" declared: the project has no kortix.yaml.`, code: 'agent_not_found' }, status: 404 as const } };
  }
  // An agent or a skill outside the caller's scope answers as an undeclared one,
  // and the catalog leaves it out (the file routes' rule).
  const hidden = await hiddenResourcesForRequest({ actor: loaded.actor, projectId, row: loaded.row });
  const raw: Record<string, unknown> = hidden && manifest ? withoutHiddenEntries(manifest.raw, hidden, manifest.path, manifest.imports?.origins) : (manifest?.raw ?? {});
  if (manifest && agentName !== null) {
    const builtin = enabledBuiltinAgentKey(agentName, projectBuiltinAgents(manifest.raw));
    const notDeclared = builtin ? null : agentNotDeclaredError(manifest, agentName, hidden?.agent ?? (() => false));
    if (notDeclared) return { error: { body: notDeclared, status: 404 as const } };
    if (!builtin && hidden?.agentConfig(agentName)) return { error: { body: agentConfigNotShared(agentName), status: 403 as const } };
  }

  const registered = raw.skills;
  // One batched fetch for every SKILL.md, not one per skill (`readProjectSkillDescriptions`, KRTX-4739).
  const projectSkillDescriptions = await readProjectSkillDescriptions(loaded.row, registered, loaded.row.defaultBranch, reader);
  return {
    catalog: buildAgentCapabilities({
      agentName: agentName ?? '',
      manifest: raw,
      managedSkills: listManagedSkills(),
      projectSkillDescriptions,
      enabledFlags: new Set(featureFlagsEnvValue(loaded.row.metadata).split(',')),
    }),
  };
}

export function registerAgentCapabilitiesRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/capabilities',
      operationId: 'capabilities.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_AGENT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: "List the project's tools, skills and extensions",
      description:
        'Every tool, skill and extension an agent of this project can be given: the built-in ones (with the feature flag a skill needs) and the ones kortix.yaml registers.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(ProjectCapabilitiesSchema, 'The project capability catalog'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId } = c.req.valid('param');
      const out = await projectCatalog(c, projectId, null);
      if ('error' in out && out.error) return c.json(out.error.body, out.error.status);
      const { agent: _agent, ...catalog } = out.catalog!;
      return c.json(catalog, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/agents/{agentName}/capabilities',
      operationId: 'agents.capabilities.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_AGENT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: "List an agent's tools, skills and extensions",
      description: 'With `path_access` on, an agent the caller may run and whose file is not shared with them answers 403 `agent_config_not_shared`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), agentName: z.string() }) },
      responses: { 200: json(CapabilitiesSchema, 'The agent capability catalog'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId, agentName } = c.req.valid('param');
      const out = await projectCatalog(c, projectId, agentName);
      if ('error' in out && out.error) return c.json(out.error.body, out.error.status);
      return c.json(out.catalog!, 200);
    },
  );
}
