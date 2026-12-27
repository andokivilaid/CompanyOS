import { modelAccessAllows, readModelAccess } from '../../llm-gateway/model-access';
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import {
  GatewayResolutionError,
  type AuthedPrincipal,
} from '@kortix/llm-gateway';
import { clampGenerationConfig } from '@kortix/llm-catalog';
import { resolveCandidates } from '../../llm-gateway/resolution/resolve-candidates';
import { catalogModelForWireModel } from '../../llm-gateway/models/catalog-models';
import { platformDefaultModelId, platformVisionModelId, servedManagedModels } from '../../llm-gateway/models/served-managed-models';
import { effectiveFallbackPolicies } from '../../llm-gateway/routing/policy-config';
import { auth, errors, json } from '../../openapi';
import { PROJECT_ACTIONS } from '../../iam/actions';
import {
  assertProjectCapability,
  loadProjectForUser,
  projectCapabilityAllowed,
} from '../lib/access';
import { agentSettingRefusal, hiddenAgentsFor } from '../lib/agent-setting-access';
import { projectsApp } from '../lib/app';
import { config } from '../../config';
import { accountMayUseManagedModels } from '../../billing/services/entitlements';
import { getAccountModelDefaults } from '../../repositories/model-preferences';
import {
  type StoredProjectRoutingPolicy,
  getProjectRoutingPolicy,
  resetProjectRoutingPolicy,
  setAgentFallback,
  setProjectRoutingPolicy,
} from '../../repositories/project-routing-policies';
import { invalidateAccountModelDefaults } from '../../llm-gateway/resolution/default-model';
import { agentFallbackInputSchema, parseProjectRoutingPolicyInput } from '../../llm-gateway/routing/project-policy';
import { resolveGatewayRoute } from '../../llm-gateway/routing';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

function operatorFallbackFor(model: string) {
  const policies = effectiveFallbackPolicies(config.LLM_GATEWAY_FALLBACK_POLICIES, servedManagedModels().map((m) => m.id));
  const policy = policies.find((candidate) =>
    candidate.models.includes(model),
  );
  return policy
    ? { models: [...policy.fallbackModels], fallbackOn: policy.fallbackOn }
    : { models: [], fallbackOn: 'transient' as const };
}

/** The stored agent chains, without the agents the caller's agent scope hides. */
async function visibleAgentFallbacks(loaded: LoadedProject, projectId: string, stored: StoredProjectRoutingPolicy | null) {
  const entries = Object.entries(stored?.agentFallbacks ?? {});
  if (entries.length === 0) return {};
  const hidden = await hiddenAgentsFor(loaded, projectId, 'read');
  return Object.fromEntries(entries.filter(([name]) => !hidden(name)));
}

async function routingPolicyDocument(loaded: LoadedProject, projectId: string, canWrite: boolean) {
  const ctx = { projectId, accountId: loaded.row.accountId, userId: loaded.userId };
  const [stored, defaults] = await Promise.all([
    getProjectRoutingPolicy(ctx.projectId),
    getAccountModelDefaults(ctx.accountId, ctx.projectId),
  ]);
  const projectDefault = defaults.projects[ctx.projectId] ?? null;
  const effectiveDefault = projectDefault ?? defaults.account ?? platformDefaultModelId();
  const defaultModelSource = projectDefault
    ? ('project' as const)
    : defaults.account
      ? ('account' as const)
      : ('platform' as const);
  const route = await resolveGatewayRoute(
    {
      userId: ctx.userId,
      accountId: ctx.accountId,
      projectId: ctx.projectId,
      defaultModel: effectiveDefault,
    },
    { requestedModel: effectiveDefault, requires: { imageInput: false } },
  );
  return {
    version: 1 as const,
    project: {
      defaultModel: projectDefault,
      visionModel: stored?.visionModel ?? null,
      defaultFallback: stored?.defaultFallback ?? null,
      rules: stored?.rules ?? [],
      // Re-clamped on every READ too (not just trusted from what was stored) —
      // the live catalog can change after a value was written (a model
      // losing reasoning_options, temperature support flipping, ...), and
      // the UI must never render a stale, now-invalid control value as if
      // it were still honored. Entries that clamp to nothing are dropped.
      modelGenerationConfig: Object.fromEntries(
        Object.entries(stored?.modelGenerationConfig ?? {})
          .map(
            ([model, entry]) =>
              [model, clampGenerationConfig(entry, catalogModelForWireModel(model))] as const,
          )
          .filter(([, clamped]) => Object.keys(clamped).length > 0),
      ),
    },
    effective: {
      defaultModel: effectiveDefault,
      defaultModelSource,
      visionModel: stored?.visionModel ?? (platformVisionModelId() || null),
      defaultFallback: {
        models: [...(route.fallbackModels ?? [])],
        fallbackOn: route.fallbackOn ?? 'transient',
      },
    },
    // Agents with their own chain. An agent that is not listed inherits the chain above.
    agents: await visibleAgentFallbacks(loaded, projectId, stored),
    platform: {
      defaultModel: platformDefaultModelId(),
      visionModel: platformVisionModelId() || null,
      defaultFallback: operatorFallbackFor(platformDefaultModelId()),
    },
    capabilities: { write: canWrite },
  };
}

const agentChainParams = z.object({ workspaceId: z.string(), agentName: z.string().min(1).max(128) });

/** The project as a model writer: 404 when it is not visible, 403 (thrown) without project.model.write. */
async function loadRoutingWriter(c: Context<AppEnv>, projectId: string): Promise<LoadedProject | null> {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (loaded) {
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MODEL_WRITE);
  }
  return loaded;
}

const routingPolicyResponses = {
  200: json(z.any(), 'Project gateway routing policy'),
  ...errors(400, 403, 404, 409),
};

export function registerGatewayRoutingPolicyRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/routing-policy',
      operationId: 'gateway.routing_policy.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: 'Get the project model routing policy',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const canWrite = await projectCapabilityAllowed(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_MODEL_READ,
      );
      return c.json(
        await routingPolicyDocument(loaded, projectId, canWrite),
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/gateway/routing-policy',
      operationId: 'gateway.routing_policy.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: 'Set the project model routing policy',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: z.any() } } },
      },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadRoutingWriter(c, projectId);
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      let policy;
      let body: unknown;
      try {
        body = await c.req.json();
        policy = parseProjectRoutingPolicyInput(body);
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json(
          {
            error: error instanceof Error ? error.message : 'Invalid routing policy',
            code: 'invalid_routing_policy',
          },
          400,
        );
      }
      const defaults = await getAccountModelDefaults(loaded.row.accountId, projectId);
      const effectivePrimary =
        policy.defaultModel ?? defaults.account ?? platformDefaultModelId();
      if (effectivePrimary && !modelAccessAllows(readModelAccess(loaded.row.metadata), effectivePrimary)) {
        return c.json({ error: 'Enable the default model and its provider before selecting it.', code: 'model_disabled' }, 409);
      }
      if (policy.defaultFallback?.models.includes(effectivePrimary)) {
        return c.json(
          {
            error: `model "${effectivePrimary}" cannot fall back to itself`,
            code: 'invalid_routing_policy',
          },
          400,
        );
      }
      // Clamp every configured entry against the model's LIVE catalog
      // capabilities before it's ever persisted — never store a temperature
      // for a temperature:false model, a reasoning effort outside the model's
      // own reasoning_options, or a max-output-tokens above its limit.output.
      // An entry that clamps to nothing (every field dropped) is dropped
      // entirely rather than stored as an empty object.
      // A body without the key (the CLI's flag mode, an older client) keeps
      // the stored settings; only an explicit map replaces them.
      const generationConfig =
        body && typeof body === 'object' && 'modelGenerationConfig' in body
          ? policy.modelGenerationConfig
          : ((await getProjectRoutingPolicy(projectId))?.modelGenerationConfig ?? {});
      const clampedGenerationConfig = Object.fromEntries(
        Object.entries(generationConfig)
          .map(
            ([model, entry]) =>
              [model, clampGenerationConfig(entry, catalogModelForWireModel(model))] as const,
          )
          .filter(([, clamped]) => Object.keys(clamped).length > 0),
      );
      await setProjectRoutingPolicy({
        projectId,
        accountId: loaded.row.accountId,
        updatedBy: loaded.userId,
        policy: { ...policy, modelGenerationConfig: clampedGenerationConfig },
      });
      invalidateAccountModelDefaults(loaded.row.accountId);
      return c.json(
        await routingPolicyDocument(loaded, projectId, true),
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/gateway/routing-policy',
      operationId: 'gateway.routing_policy.delete',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: 'Remove the project model routing policy',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadRoutingWriter(c, projectId);
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await resetProjectRoutingPolicy({ projectId, accountId: loaded.row.accountId });
      invalidateAccountModelDefaults(loaded.row.accountId);
      return c.json(
        await routingPolicyDocument(loaded, projectId, true),
      );
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/gateway/routing-policy/agents/{agentName}',
      operationId: 'gateway.routing_policy.agent.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: "Set one agent's own fallback models",
      description:
        "Replaces the workspace's fallback chain and per-model exceptions for this agent's sessions. An empty `models` means no fallback. The agent's own model and the workspace's model access do not change.",
      ...auth,
      request: {
        params: agentChainParams,
        body: { content: { 'application/json': { schema: z.any() } } },
      },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadRoutingWriter(c, projectId);
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const chain = agentFallbackInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!chain.success) {
        return c.json(
          { error: chain.error.issues.map((issue) => issue.message).join('; '), code: 'invalid_routing_policy' },
          400,
        );
      }
      const { agentName } = c.req.valid('param');
      const refused = await agentSettingRefusal(loaded, projectId, agentName);
      if (refused) return c.json(refused.body, refused.status);
      await setAgentFallback({ projectId, agentName, fallback: chain.data, updatedBy: loaded.userId });
      return c.json(await routingPolicyDocument(loaded, projectId, true));
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/gateway/routing-policy/agents/{agentName}',
      operationId: 'gateway.routing_policy.agent.delete',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MODEL_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: "Remove one agent's own fallback models, so it uses the workspace's",
      ...auth,
      request: { params: agentChainParams },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadRoutingWriter(c, projectId);
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const { agentName } = c.req.valid('param');
      // No manifest is needed: the chain of a removed agent can be cleared. One the caller cannot see is kept.
      if (!(await hiddenAgentsFor(loaded, projectId, { write: null }))(agentName)) {
        await setAgentFallback({ projectId, agentName, fallback: null, updatedBy: loaded.userId });
      }
      return c.json(await routingPolicyDocument(loaded, projectId, true));
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/gateway/routing-policy/preview',
      operationId: 'gateway.routing_policy.preview',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['gateway'],
      summary: 'Preview a model routing policy',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: z.object({
                requestedModel: z.string().trim().min(1).max(128),
                imageInput: z.boolean().default(false),
              }),
            },
          },
        },
      },
      responses: routingPolicyResponses,
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const body = await c.req.json();
      const defaults = await getAccountModelDefaults(loaded.row.accountId, projectId);
      const freeModelsOnly = !(await accountMayUseManagedModels(loaded.row.accountId));
      const principal: AuthedPrincipal = {
        userId: loaded.userId,
        accountId: loaded.row.accountId,
        projectId,
        freeModelsOnly,
        defaultModel: defaults.projects[projectId] ?? defaults.account ?? undefined,
      };
      const route = await resolveGatewayRoute(principal, {
        requestedModel: body.requestedModel,
        requires: { imageInput: body.imageInput === true },
      });
      const models = [route.primaryModel, ...(route.fallbackModels ?? [])];
      // This is an AVAILABILITY PREVIEW, not a generation request: its whole
      // contract is "tell me which of these models are usable right now",
      // per-model. resolveCandidates THROWS a typed GatewayResolutionError
      // (e.g. provider_not_connected) instead of returning [] when a model
      // isn't servable — correct for an actual generation call, but here it
      // must degrade to `available: false` for JUST that model rather than
      // fail the whole Promise.all/response for every model in the list.
      const availability = await Promise.all(
        models.map(async (model) => {
          try {
            return { model, available: (await resolveCandidates(principal, model)).length > 0 };
          } catch (err) {
            if (err instanceof GatewayResolutionError) return { model, available: false };
            throw err;
          }
        }),
      );
      return c.json({ version: 1, route, models: availability });
    },
  );
}
