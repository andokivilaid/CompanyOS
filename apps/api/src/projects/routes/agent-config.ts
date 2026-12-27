import { ManifestWriteRefusedError } from '../manifest-io';
import { grantNewlyHolds } from '../agents/automerge-grant';
import { configCommitMessage } from '../lib/config-commit-message';
import { retryRevisionConflict } from '../lib/revision-retry';
import { isVolumeVersion, saveConfigChange } from '../lib/config-save';
import { requestConfigWriter } from '../../middleware/config-writer';
// Agent-config CRUD — the dashboard "agent builder" surface.
//
// One kortix.yaml block per agent holds its behavior keys and grants, plus the
// prompt: inline `prompt`, or the file its `prompt_file` names (served as
// `file`). The wire shape is `block` (grants) plus `block.behavior` (behavior +
// `prompt`); see `agentConfigViewV3` / `applyAgentConfigV3` in
// ../lib/agent-config-v2.ts. PUT writes kortix.yaml and, at most, the prompt
// file in ONE atomic commit (commitMultipleFilesToBranch) after validating, so
// a bad request never partially lands.
//
// Distinct from ./agent-scope.ts, which writes ONLY the grant subset
// (secrets/connectors/apps/policy sets).
//
// Manager-gated on project.agent.write (same leaf the scope editor
// and every other customize mutation use), threaded through
// assertProjectCapability so the agent-grant fold fires.

import { createRoute, z } from '@hono/zod-openapi';
import { ignoredAgentSettings } from '@kortix/api-contract/runtime-relay';
import {
  AGENT_TITLE_MAX_LENGTH,
  EVERY_GRANT,
  MAX_AGENT_ACCOUNTS_PER_CONNECTOR,
  MAX_RULES_PER_POLICY_SET,
  type ManifestIssue,
  isManifestSyntaxError,
  SLUG_RE,
  SPACE_SLUG_RE,
} from '@kortix/manifest-schema';
import { eq } from 'drizzle-orm';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { auth, boundedIssues, errors, json } from '../../openapi';
import { db } from '../../shared/db';
import { resolveTemplateBySlug } from '../../snapshots/templates';
import { extractAgents, agentNotDeclaredError, grantsByAgent } from '../agents';
import { builtinAgentConfigView, builtinAgentWriteRefusal, enabledBuiltinAgentKey, projectBuiltinAgents } from '../lib/my-kortix-agent';
import { changedPolicySet, kortixPermissionBeyondCaller } from '../../iam/agent-grant-ceiling';
import { assertNoGrantEscalation } from '../../middleware/agent-grant-ceiling';
import { isRepoFileNotFoundError } from '../git';
import { configReaderAt, configReferences, rethrowConfigVolumeUnavailable, type ConfigRefReader } from '../config-source';
import { agentFilePath, promptFileStillNeeded } from '../agent-files';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/branches';
import { isRemotePushPolicyRejection } from '../git/mirror';
import {
  assertAgentSessionWorkspaceAllowsRepository,
  assertProjectCapability,
  loadProjectForUser,
} from '../lib/access';
import { CONFIG_VOLUME_ROUTE, sessionReadsConfigOnly } from '../lib/http-project-access';
import {
  type AgentBlock,
  agentConfigViewV3,
  applyAgentConfigV3,
  applyDefaultAgentV2,
  normalizeRequiredConnectorAliases,
  readAgentBlockV2,
  dropEmptyPolicySets,
} from '../lib/agent-config-v2';
import { projectsApp } from '../lib/app';
import { HELD_CHANGE_DESCRIPTION, HeldChangeFieldsSchema } from '../lib/held-change-response';
import { actsAsPerson } from '../held-changes';
import { defaultAgentSeen, hiddenResourcesForRequest, hiddenResourcesForWrite, resourceDenierAtRef, type ResourceDenier } from '../lib/project-resources';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { AgentBehaviorConfigSchema } from '../lib/compile-agent-config';
import { withProjectGitAuth } from '../lib/git';
import { loadManifestForEdit, manifestReadRefusal } from '../lib/triggers';
import { allowStaleMirrorReads } from '../git/mirror';
import { MANIFEST_FILENAME, manifestWrites } from '../triggers';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';
import { metadataMerge, projectsView, updateProjectRows } from '../../workspaces/rows';
import { agentTreePath } from '../../iam/path-access';
import { assertConfigWriteGate } from '../lib/config-write-gate';
import { agentConfigAccessFor, agentConfigNotShared, agentConfigUnread, agentPageReadsLevel, agentSeenBy, agentSuggestionOf, agentWriteSuggestsAtRead, personHeldReader } from '../lib/agent-config-access';

// A grant set on the wire: an allowlist, or the "all"/"none" sentinels. The
// deep per-entry validation (grantable kortix_permissions actions, etc.) happens in
// validateManifest via applyAgentConfigV3 — this schema only guards the shape.
// `"*"` is kortix.yaml's spelling of every name; `all` is the wire's (both accepted).
const GrantSetSchema = z.union([
  z.literal('all'),
  z.literal('*'),
  z.literal('none'),
  z.array(z.string().min(1).max(200)).max(500),
]);

// `agents.<name>.skills` / `.extensions`: a grant set, or `{ exclude }`:
// every registered name but those. validateManifest checks every name.
const ExcludableGrantSetSchema = z.union([
  GrantSetSchema,
  z.object({ exclude: z.array(z.string().min(1).max(200)).max(500) }).strict(),
]);

// `agents.<name>.tools`: "*"/all, none, an allowlist, or an exclude list.
// validateManifest checks the names.
const AgentToolsSchema = z.union([
  z.literal('all'),
  z.literal('*'),
  z.literal('none'),
  z.array(z.string().min(1).max(200)).max(500),
  z.object({ exclude: z.array(z.string().min(1).max(200)).max(500) }).strict(),
]);

// An agent's own rule set inline (AD41). Its rules are checked by the manifest validator, as a declared set's.
const AgentInlinePolicySetSchema = z
  .object({
    description: z.string().optional(),
    policies: z.array(z.record(z.string(), z.unknown())).max(MAX_RULES_PER_POLICY_SET),
  })
  .strict();

// The agent's grants and settings (`block`); its behavior rides in `behavior`.
const AgentBlockSchema = z
  .object({
    enabled: z.boolean().optional(),
    tools: AgentToolsSchema.optional(),
    // The `environments` entry the agent runs in, or `default` (the Kortix image, open internet).
    environment: z.string().min(1).max(128).regex(SLUG_RE).optional(),
    // Deprecated request alias of `environment` from older clients: a template slug is the
    // environment of the same name. The handler moves it to `environment`.
    sandbox: z.string().min(1).max(128).regex(SLUG_RE).optional(),
    // The agent's space (`agents.<name>.space`). Grouping only.
    // Empty string clears it (the handler drops empties).
    space: z.union([z.literal(''), z.string().min(1).max(63).regex(SPACE_SLUG_RE)]).optional(),
    connectors: GrantSetSchema.optional(),
    connectors_required: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
    // Deprecated request alias. The handler normalizes it before serialization.
    connectors_personal: z.array(z.string().min(1).max(200)).max(500).optional(),
    // Connector slug → policy set name, or the agent's own set inline
    // (`{ description, policies }`, AD41). A PUT that omits it keeps the
    // declared value; one that sends it back unchanged writes it unchanged; one
    // that changes it (a name, or an inline rule or description) needs
    // project.connector.write too. The manifest validator checks each value.
    policy_sets: z.record(z.string().min(1).max(128), z.union([z.string().max(64), AgentInlinePolicySetSchema])).optional(),
    // Connector slug → the accounts the agent runs as (AD42; no effect yet).
    // Kept, sent back and changed as `policy_sets` is, with the same check.
    accounts: z.record(z.string().min(1).max(128), z.array(z.record(z.string(), z.unknown())).max(MAX_AGENT_ACCOUNTS_PER_CONNECTOR)).optional(),
    secrets: GrantSetSchema.optional(),
    skills: ExcludableGrantSetSchema.optional(),
    // Kortix Apps (by slug) this agent may open when restricted/private (§2.5).
    apps: GrantSetSchema.optional(),
    kortix_permissions: GrantSetSchema.optional(),
    // Deprecated (`agent-subagents`): accepted from older clients and dropped on save.
    subagents: GrantSetSchema.optional(),
    // A PUT that omits one of these grants keeps the declared value.
    commands: GrantSetSchema.optional(),
    extensions: ExcludableGrantSetSchema.optional(),
    codemode: z.enum(['on', 'only', 'off']).optional(),
    // The agent's display name (`agents.<name>.title`). The key stays its id.
    title: z.string().trim().min(1).max(AGENT_TITLE_MAX_LENGTH).optional(),
    // A program agent's command (`agents.<name>.run`): each turn runs it in place of a model.
    run: z.string().trim().min(1).max(4096).optional(),
    // A program agent's run limit, a duration (`30m`). The manifest validator checks its range.
    timeout: z.string().trim().min(1).max(32).optional(),
    // What a full context does: `record` (default) resets onto the searchable record; `summary` compacts.
    context: z.enum(['record', 'summary']).optional(),
    // Deprecated request alias of kortix_permissions. The handler normalizes it
    // (normalizeKortixPermissionAliases) before serialization.
    kortix_cli: GrantSetSchema.optional(),
    // Obsolete (a session never checks out the repository at boot): accepted from
    // older clients and dropped.
    repository_access: z.boolean().optional(),
    // Obsolete: repos and setup live on the agent's environment (`environments.<name>`). Dropped.
    workspace: z.unknown().optional(),
    // Server-owned; accepted so a GET → PUT round trip keeps working. Only the
    // value already in effect (the block's `prompt_file`) is allowed.
    file: z.string().max(1024).optional(),
    // The agent's behavior half: the behavior keys of its kortix.yaml block + its prompt.
    behavior: AgentBehaviorConfigSchema.optional(),
    // Server-owned: the GET returns them, so a GET → PUT round trip carries
    // them back. The handler drops them and the declared
    // value stays. Strict-rejecting them made every save of such an agent 400.
    network_egress: z.unknown().optional(),
    harnesses: z.unknown().optional(),
  })
  .strict();

const DefaultAgentBodySchema = z.object({ agent: z.string().min(1).max(200) });
const DefaultAgentResponseSchema = z.object({
  ok: z.boolean(),
  default_agent: z.string(),
});

/**
 * A commit the remote rejected by repository policy — branch protection,
 * repository rules, or a server-side hook — is a PERMANENT, user-actionable
 * outcome. The same commit is rejected on every retry, so it must be a typed
 * 409 the dashboard renders as a message, never a 5xx that pages Better Stack
 * (prod pattern `5e505349…`:
 * `Failed to commit agent config: … push declined due to repository rule violations`).
 *
 * The branch name is not customer data; the raw git stderr is omitted because
 * it carries the customer's repository URL.
 */
function pushPolicyRejectedBody(branch: string) {
  return {
    error:
      `The repository rejected the push to "${branch}" because of its branch protection or repository rules. ` +
      `Allow the Kortix GitHub App to push to "${branch}", or connect a repository where it can, then try again.`,
    code: 'repository_push_rejected',
  };
}

/**
 * `manifest` with no agent `name` and no default agent: the manifest the
 * default-agent validator reads for an agent the caller's scope hides. It
 * never accepts `name` as the default, so the answer is an undeclared agent's.
 */
function withoutAgent(manifest: Awaited<ReturnType<typeof loadManifestForEdit>>, name: string): typeof manifest {
  const { default_agent: _default, ...raw } = manifest.raw;
  const agents = raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents) ? Object.fromEntries(Object.entries(raw.agents).filter(([key]) => key !== name)) : raw.agents;
  return { ...manifest, raw: { ...raw, agents } };
}

/** The caller's file scope (`resourceDenierAtRef`), read only when a prompt file is to be read: null hides nothing. */
type PromptFileScope = () => Promise<ResourceDenier | null>;

/** The file scope of the request's caller at `ref` (the head config, and the config at `ref` when it is another version), read at most once. */
function promptFileScope(ctx: Parameters<typeof resourceDenierAtRef>[0], ref: string): PromptFileScope {
  let denier: Promise<ResourceDenier | null> | undefined;
  return () => (denier ??= resourceDenierAtRef(ctx, ref));
}

/**
 * A v3 agent's prompt file text, read with `reader`, or null when it names
 * none or the file is absent. A file the caller's file scope hides (the file
 * of an agent or a skill IAM closes to them) reads as an absent one: an agent
 * the caller may open does not serve such a file through `prompt_file`.
 */
async function promptFileText(reader: ConfigRefReader, block: Record<string, unknown> | null, scope: PromptFileScope): Promise<string | null> {
  const path = block?.prompt_file;
  if (typeof path !== 'string') return null;
  if ((await scope())?.isDenied(path)) return null;
  try {
    return await reader.readFile(path);
  } catch (err) {
    if (isRepoFileNotFoundError(err)) return null;
    throw err;
  }
}

/**
 * The reader of the version `manifest` was read at (`commit`): the prompt
 * file is then read at the version whose manifest names it, the version the
 * caller's file scope is decided at, and a push the mirror fetches in between
 * moves neither. `reader` itself when the manifest names no version or
 * `reader` reads it already (the config volume). A git reader at the commit
 * takes `reader`'s credential: no second resolve.
 */
async function readerAtManifest(
  row: Parameters<typeof configReaderAt>[0],
  reader: ConfigRefReader,
  manifest: { commit?: string | null },
): Promise<ConfigRefReader> {
  const at = manifest.commit;
  if (!at || at === reader.version) return reader;
  return configReaderAt(reader.gitProject ? await reader.gitProject() : row, at, { gitAuth: 'none' });
}

/**
 * A v3 agent's prompt file text at `branch` (a branch, a commit or a config
 * volume version), or null when it names none or the file is absent or
 * hidden from the caller (`promptFileText`). A workspace served from its
 * config volume reads the volume head for a branch (`configReaderAt`).
 */
async function readPromptFileV3(
  project: Parameters<typeof withProjectGitAuth>[0] | Awaited<ReturnType<typeof withProjectGitAuth>>,
  branch: string,
  block: Record<string, unknown> | null,
  scope: PromptFileScope,
): Promise<string | null> {
  if (typeof block?.prompt_file !== 'string') return null;
  return promptFileText(await configReaderAt(project, branch, { gitAuth: 'eager' }), block, scope);
}

export function registerAgentConfigRoutes(): void {
  // GET /v1/projects/:projectId/agents/:agentName/config
  // The agent's block for editing: grants as `block`, behavior + prompt as
  // `block.behavior`.
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/agents/{agentName}/config',
      operationId: 'agents.config.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Get an agent\'s configuration',
      description:
        'With `path_access` on and the config volume serving the workspace, a person\'s answer adds `access` (their level on `/Config/agents/<name>.yaml`: `read`, `write` or `manage`, and `saves`, the keys a save at write applies) and, when their own open suggestion holds the agent\'s file, `suggestion` (`cr_id`, `number`, `revision`): `block` is then the suggestion\'s copy, and the next save joins it. An agent the caller may run and whose file is not shared with them: 403 `agent_config_not_shared`.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), agentName: z.string() }) },
      responses: { 200: json(z.any(), 'The agent config block'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const agentName = c.req.param('agentName');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // In view mode the agent's file is read at the config volume head, at the session's level (M1 is git only).
      await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId, loaded.row, CONFIG_VOLUME_ROUTE);

      // The manifest read stays forced: a GET right after a PUT may land on
      // another replica, and the editor must read back what was saved. It proves the default branch
      // with one `ls-remote` and fetches only when it moved. The prompt-file read
      // below then uses that just-proven mirror instead of starting a second
      // fetch. One reader serves both reads: on git one git-auth resolve, and
      // a workspace served from its config volume resolves none.
      allowStaleMirrorReads();
      let reader;
      let manifest;
      // With `path_access` on and the volume serving, a person reads their own open suggestion's copy (A7.7):
      // an edit builds on it and its save joins it, never a stale copy of the head.
      let levelRead = false;
      try {
        reader = await configReaderAt(loaded.row, loaded.row.defaultBranch, { gitAuth: 'eager' });
        levelRead = agentPageReadsLevel(loaded.row, reader.store, loaded.actor);
        manifest = await loadManifestForEdit(
          loaded.row,
          reader,
          levelRead ? { heldFor: personHeldReader(requestConfigWriter(c, loaded.row.accountId)) } : undefined,
        );
      } catch (e) {
        rethrowDatabaseError(e);
        rethrowConfigVolumeUnavailable(e);
        const readRefused = manifestReadRefusal(e);
        if (readRefused) return c.json(readRefused.body, readRefused.status);
        if (isManifestSyntaxError(e)) {
          // Repair mode: My Kortix runs while kortix.yaml is not YAML, and its
          // config is platform-owned. Every other agent names the error.
          const builtinKey = enabledBuiltinAgentKey(agentName, { my_kortix: true });
          if (builtinKey) return c.json(builtinAgentConfigView(builtinKey, null));
          return c.json({ error: `kortix.yaml is not valid YAML (${e.message}). Only My Kortix runs until it is fixed.`, code: 'manifest_invalid' }, 409);
        }
        return c.json(
          { error: (e as Error).message || 'failed to read manifest', code: 'manifest_read' },
          400,
        );
      }

      // A built-in agent the project runs (My Kortix, slug `mykortix`) is listed by
      // /detail but declared nowhere in kortix.yaml. Its config is
      // platform-owned: answer the read-only view, never the roster 404. No
      // grant names a built-in agent, so no scope hides it, also while the
      // scope cannot be decided: My Kortix is the agent that repairs the config.
      const builtinKey = enabledBuiltinAgentKey(agentName, projectBuiltinAgents(manifest.raw));

      // An agent outside the caller's agent scope answers as an undeclared one,
      // and the declared list leaves it out (the file routes' rule).
      const hidden = await hiddenResourcesForRequest({ actor: loaded.actor, projectId, row: loaded.row });
      if (!builtinKey && hidden?.agent(agentName)) return c.json(agentNotDeclaredError(manifest, agentName, hidden.agent), 404);
      // One they may run and whose file is not shared with them: its name is no secret, its file is.
      if (!builtinKey && hidden?.agentConfig(agentName)) return c.json(agentConfigNotShared(agentName), 403);

      const read = readAgentBlockV2(manifest, agentName);
      if (!read.ok) return c.json({ error: read.error, code: 'manifest_malformed' }, 400);
      // `path_access` on: the name of a default agent hidden from them is not told here either.
      const defaultAgent = resolveFeatureFlag(loaded.row.metadata, 'path_access') ? defaultAgentSeen(read.defaultAgent, hidden) : read.defaultAgent;
      if (builtinKey) return c.json(builtinAgentConfigView(builtinKey, defaultAgent));

      // A name the manifest does not declare is a 404, not an empty success:
      // the dashboard's editor contract says a missing agent answers 404 (its
      // not-found state comes from /detail), and the CLI's `agents config` /
      // `agents scope --show` must not exit 0 on a phantom agent
      // (KRTX-2071/KRTX-2535).
      if (read.block === null) {
        const notDeclared = agentNotDeclaredError(manifest, agentName, hidden?.agent ?? (() => false));
        if (notDeclared) return c.json(notDeclared, 404);
      }

      // One YAML block holds behavior and grants; the prompt is inline or in `prompt_file`.
      let block: Record<string, unknown> | null = null;
      if (read.block) {
        // A prompt file that cannot be read, or that the caller's file scope hides, shows as no prompt,
        // unless the config volume or the database is down: those answer their own errors.
        // The file and the scope are read at the version the manifest was read at.
        const scope = promptFileScope({ actor: loaded.actor, projectId, row: loaded.row }, manifest.commit ?? loaded.row.defaultBranch);
        const promptText = await readerAtManifest(loaded.row, reader, manifest).then((at) => promptFileText(at, read.block, scope)).catch((err: unknown) => {
          rethrowDatabaseError(err);
          rethrowConfigVolumeUnavailable(err);
          return null;
        });
        const view = agentConfigViewV3(read.block, promptText);
        block = { ...view.governance, behavior: view.behavior };
      }

      // A7.2: the person's level on the agent's file decides Save, Suggest or view only; flag off, none is read.
      const access = levelRead ? await agentConfigAccessFor(loaded.actor, loaded.row, agentName) : null;
      const suggestion = levelRead ? agentSuggestionOf(manifest.held, agentFilePath(loaded.row.manifestPath ?? MANIFEST_FILENAME, agentName)) : null;
      return c.json({
        agent: agentName,
        // Wire constant: clients released before the one manifest format read it.
        schema_version: 3,
        editable: true,
        default_agent: defaultAgent,
        block,
        // Every new session runs pi. The editor marks the agent settings pi
        // ignores instead of letting them look applied.
        harness: 'pi',
        ignored_settings: ignoredAgentSettings('pi'),
        ...(access ? { access } : {}),
        ...(suggestion ? { suggestion } : {}),
      });
    },
  );

  // PUT /v1/projects/:projectId/default-agent
  // `kortix.yaml.default_agent` is durable truth; project.metadata.default_agent
  // is the read-optimized mirror used by session creation and channel surfaces.
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/default-agent',
      operationId: 'default_agent.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Set the project default agent',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': { schema: DefaultAgentBodySchema },
          },
        },
      },
      responses: {
        200: json(DefaultAgentResponseSchema, 'Updated project default agent'),
        202: json(DefaultAgentResponseSchema.merge(HeldChangeFieldsSchema), HELD_CHANGE_DESCRIPTION),
        ...errors(400, 403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // In view mode the save is on the config volume, at the session's level on the root manifest (M1 is git only).
      await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId, loaded.row, CONFIG_VOLUME_ROUTE);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
      );

      const parsed = DefaultAgentBodySchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { error: 'Invalid body', code: 'invalid_body', ...boundedIssues(parsed.error.issues) },
          400,
        );
      }
      const agentName = parsed.data.agent.trim();

      const writer = requestConfigWriter(c, loaded.row.accountId);
      let manifest: Awaited<ReturnType<typeof loadManifestForEdit>>;
      try {
        // An agent session with an open held config change edits its held copy (P4.4).
        manifest = await loadManifestForEdit(loaded.row, undefined, { heldFor: writer });
      } catch (error) {
        rethrowDatabaseError(error);
        // A config volume outage answers its 503, never "kortix.yaml cannot be read".
        rethrowConfigVolumeUnavailable(error);
        const readRefused = manifestReadRefusal(error);
        if (readRefused) return c.json(readRefused.body, readRefused.status);
        return c.json(
          { error: (error as Error).message || 'failed to read manifest', code: 'manifest_read' },
          400,
        );
      }

      // A declared agent outside the caller's agent scope is not made the default: it answers as an undeclared one.
      const hidden = await hiddenResourcesForWrite({ actor: loaded.actor, projectId, row: loaded.row }, manifest);
      // In view mode a session reaches this route (M1 is git only): it makes the default only an agent whose file it
      // reads. Any other name answers as an undeclared one, declared or not, so the form tells no hidden name.
      const unseen = sessionReadsConfigOnly(c) ? await hiddenResourcesForRequest({ actor: loaded.actor, projectId, row: loaded.row }) : null;
      const closed = (hidden?.agent(agentName) ?? false) || (unseen?.agentConfig(agentName) ?? false);
      const applied = applyDefaultAgentV2(closed ? withoutAgent(manifest, agentName) : manifest, agentName);
      if (!applied.ok) {
        return c.json({ error: applied.error, code: 'invalid_config', ...boundedIssues(applied.issues) }, 400);
      }
      if (closed) {
        // Not reached while the validator flags every undeclared `default_agent`. It still answers in the undeclared name's shape.
        const issues: ManifestIssue[] = [{ path: 'default_agent', message: `"${agentName}" is not a declared agent.`, severity: 'error' }];
        return c.json({ error: `default_agent: "${agentName}" is not a declared agent.`, code: 'invalid_config', ...boundedIssues(issues) }, 400);
      }
      // A writer points the `default` session only at an agent whose grant it
      // holds (a governed agent: the whole grant; a person: its Kortix
      // permissions): every `default` session runs with that grant
      // (iam/agent-grant-ceiling.ts). Checked before anything is written: here
      // on git; on the config volume by the write path (check 4, the same
      // rule and the same default-session target), which holds an agent's
      // escalation for a person (202, Config Volume Plan P4.4).
      if (!isVolumeVersion(manifest.commit)) {
        // With `builtin_agents` read: a `default_agent` that names My Kortix runs its platform grant.
        await assertNoGrantEscalation(
          c,
          loaded.actor,
          projectId,
          grantsByAgent({ ...extractAgents(manifest), builtinAgents: projectBuiltinAgents(manifest.raw) }),
          grantsByAgent({ ...extractAgents({ ...manifest, raw: applied.raw }), builtinAgents: projectBuiltinAgents(applied.raw) }),
        );
      }

      manifest.raw = applied.raw;
      const manifestPath = manifest.path || loaded.row.manifestPath || MANIFEST_FILENAME;
      const writes = manifestWrites(manifest, manifestPath);
      if (isVolumeVersion(manifest.commit)) {
        // Read from the config volume: saved there, on the version read.
        const saved = await saveConfigChange(writer, loaded.row, {
          files: writes.files, removes: writes.deletes, base: manifest.commit, message: `chore: set default agent to ${agentName}`, heldRead: manifest.held ?? null,
        }, manifestPath);
        // Held for a person (P4.4): nothing was saved, so the metadata mirror below stays as it is.
        if (saved.held) return c.json({ ok: true, default_agent: agentName, ...saved.body }, 202);
        if (!saved.ok) return c.json(saved.body, saved.status);
      } else {
        try {
          const gitProject = await withProjectGitAuth(loaded.row);
          await commitMultipleFilesToBranch(gitProject, {
            files: writes.files,
            deletes: writes.deletes,
            alsoExpect: writes.alsoExpect,
            message: configCommitMessage(`chore: set default agent to ${agentName}`),
            branch: loaded.row.defaultBranch,
            expectedFileRevision:
              manifest.revision === undefined
                ? undefined
                : {
                    path: manifestPath,
                    sha: manifest.revision,
                    candidatePaths: manifest.candidatePaths,
                  },
          });
        } catch (error) {
          if (error instanceof ManifestWriteRefusedError) throw error;
          if (error instanceof GitFileRevisionConflictError) {
            return c.json({ error: error.message }, 409);
          }
          if (isRemotePushPolicyRejection(error)) {
            return c.json(pushPolicyRejectedBody(loaded.row.defaultBranch), 409);
          }
          rethrowDatabaseError(error);
          return c.json(
            { error: `Failed to commit default agent: ${(error as Error).message || String(error)}` },
            502,
          );
        }
      }

      // FIX-J: SQL-side atomic merge of ONLY `default_agent`. A git-commit round-trip
      // sits above between this handler's metadata read and write — the widest lost-
      // update window — so a whole-object write here could revert a routing pin
      // activated in that gap. The merge reads the CURRENT row under its own lock.
      await updateProjectRows(eq(projectsView.projectId, projectId), { metadata: metadataMerge({ default_agent: agentName }), updatedAt: new Date() });

      return c.json({ ok: true, default_agent: agentName }, 200);
    },
  );

  // PUT /v1/projects/:projectId/agents/:agentName/config
  // Replace the agent's block in kortix.yaml (validated via the manifest-schema
  // validator), and the prompt file when the prompt changed. Both are written
  // in one commit.
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/agents/{agentName}/config',
      operationId: 'agents.config.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Set an agent\'s configuration',
      description: 'A Kortix permission the save adds to the agent needs the caller to hold it (403 `grant_exceeds_own_access` naming it), as `POST /agents/{agentName}/grants` asks.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), agentName: z.string() }),
        body: { content: { 'application/json': { schema: AgentBlockSchema } } },
      },
      responses: {
        200: json(z.any(), 'Updated agent config'),
        202: json(z.any(), `${HELD_CHANGE_DESCRIPTION}. The body of a 200, plus \`held\`, \`change_request\` and \`message\`.`),
        ...errors(400, 403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const agentName = c.req.param('agentName');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // In view mode too (M1): the form takes a name, and its answers would tell a session whether an agent whose file
      // it may not read exists. A session edits an agent file it may write with `kortix config push` or Files.
      await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId, loaded.row);
      // `project.agent.write`; with `path_access` on, read on the agent's file (the save decides: config-write-gate.ts).
      await assertConfigWriteGate(c, loaded, 'agent', () => [agentTreePath(agentName)]);

      const parsed = AgentBlockSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { error: 'Invalid body', code: 'invalid_body', ...boundedIssues(parsed.error.issues) },
          400,
        );
      }

      // Split the wire body into its two homes. Drop undefined keys
      // (governance side) so an omitted field never serializes as an explicit
      // `null`/`undefined` into the YAML block.
      const {
        behavior: behaviorName,
        file: requestedFile,
        network_egress: _declaredEgress,
        harnesses: _declaredHarnesses,
        workspace: _obsoleteWorkspace,
        sandbox: legacySandbox,
        ...governanceFields
      } = parsed.data;
      const governanceRaw = { ...governanceFields, ...(governanceFields.environment === undefined && legacySandbox !== undefined ? { environment: legacySandbox } : {}) };
      const normalizedGovernance = normalizeRequiredConnectorAliases(governanceRaw);
      if (!normalizedGovernance.ok) {
        return c.json({ error: normalizedGovernance.error, code: 'invalid_body' }, 400);
      }
      const governanceBlock: AgentBlock = {};
      for (const [key, value] of Object.entries(normalizedGovernance.block)) {
        if (value === undefined) continue;
        // `space: ''` clears it: the block is a whole-block replace, so leaving
        // the key out removes it instead of writing an empty string.
        if (key === 'space' && value === '') continue;
        governanceBlock[key] = value;
      }

      const writer = requestConfigWriter(c, loaded.row.accountId);
      // One read, edit and save of kortix.yaml. Another save can land in between (the page saving two things, an
      // agent, a push): the edit then runs again on the new file, each check included.
      const save = async () => {
        let manifest;
        try {
          // An agent session with an open held config change edits its held copy (P4.4).
          manifest = await loadManifestForEdit(loaded.row, undefined, { heldFor: writer });
        } catch (e) {
          rethrowDatabaseError(e);
          rethrowConfigVolumeUnavailable(e);
          const readRefused = manifestReadRefusal(e);
          if (readRefused) return c.json(readRefused.body, readRefused.status);
          return c.json(
            { error: (e as Error).message || 'failed to read manifest', code: 'manifest_read' },
            400,
          );
        }

        // A built-in agent's configuration is platform-owned: a write here would
        // only add an `agents.meta` block that the platform ignores.
        const builtinKey = enabledBuiltinAgentKey(agentName, projectBuiltinAgents(manifest.raw));
        if (builtinKey) return c.json(builtinAgentWriteRefusal(builtinKey), 409);

        // A declared agent outside the caller's agent scope is not written: it answers as an undeclared one, as on GET.
        // Declared: in the head config or in this manifest. Any other name is created, as for any caller with project.agent.write.
        // With `path_access` on, a reader without `project.agent.write` suggests (AD2): a read grant opens the name.
        const hidden = await hiddenResourcesForWrite({ actor: loaded.actor, projectId, row: loaded.row }, manifest, {
          suggestsAtRead: await agentWriteSuggestsAtRead(loaded.actor, loaded.row),
        });
        // A person gets that answer for a free name too, when they see nothing at its path: it does not tell that an agent has the name.
        const closedToPerson = actsAsPerson(loaded.actor) && (await agentSeenBy({ actor: loaded.actor, projectId, row: loaded.row }, agentName)) === 'hidden';
        if (hidden?.agent(agentName) || closedToPerson) return c.json(agentNotDeclaredError(manifest, agentName, hidden?.agent ?? (() => false)), 404);
        if (await agentConfigUnread({ actor: loaded.actor, projectId, row: loaded.row }, agentName, manifest)) return c.json(agentConfigNotShared(agentName), 403);

        if (typeof governanceBlock.environment === 'string') {
          const declared = manifest.raw.environments as Record<string, unknown> | undefined;
          // Declared in kortix.yaml, `default`, or a sandbox template made in the dashboard.
          // The store the manifest was read from decides first: the template list of a
          // workspace served from its config volume reads the volume, with no git credential;
          // git resolves its credential as before, and a failure of it answers as before.
          const known =
            governanceBlock.environment === 'default' ||
            Boolean(declared && governanceBlock.environment in declared) ||
            (await resolveTemplateBySlug(
              isVolumeVersion(manifest.commit) ? loaded.row : await withProjectGitAuth(loaded.row),
              governanceBlock.environment,
            ).then(() => true, () => false));
          if (!known) {
            return c.json(
              {
                error: `Unknown environment "${governanceBlock.environment}"`,
                code: 'invalid_config',
                ...boundedIssues([
                  {
                    path: `agents.${agentName}.environment`,
                    message: `must name an environment declared under \`environments\`, a sandbox template of this workspace, or "default" (the Kortix image).`,
                    severity: 'error',
                  },
                ]),
              },
              400,
            );
          }
        }

        // The caller's file scope: the head config and the commit this manifest was read at, as the agent name check above reads.
        // A write: a config grant opens a prompt file the scope hides only at write or above.
        const fileScope = promptFileScope({ actor: loaded.actor, projectId, row: loaded.row, need: 'write' }, manifest.commit ?? loaded.row.defaultBranch);
        // Behavior, grants and prompt are one YAML block plus its prompt file.
        const edit = await prepareAgentConfigV3(
          loaded.row,
          manifest,
          agentName,
          { governance: governanceBlock, requestedFile, behavior: behaviorName },
          fileScope,
        );
        if (!edit.ok) return c.json(edit.body, edit.status);
        // A prompt file the caller's file scope hides (a closed agent's) is not written or removed: the answer of `PUT files/content` there.
        for (const promptPath of [edit.extraWrite?.path, edit.promptRemove]) {
          if (promptPath && (await fileScope())?.isDenied(promptPath)) {
            return c.json({ error: 'File not found' }, 404);
          }
        }

        // `policy_sets: {}` or `accounts: {}` clears them: write no key at all.
        const writtenBlock = (edit.raw.agents as Record<string, Record<string, unknown>> | undefined)?.[agentName];
        if (writtenBlock) dropEmptyPolicySets(writtenBlock);
        if (writtenBlock?.accounts && typeof writtenBlock.accounts === 'object' && Object.keys(writtenBlock.accounts).length === 0) delete writtenBlock.accounts;
        // `tools` omitted is every tool, the one grant that defaults open: write
        // it so the file says what the agent holds.
        if (writtenBlock && writtenBlock.tools === undefined) writtenBlock.tools = EVERY_GRANT;
        // Re-parse through the runtime grant reader before committing.
        const parsedCheck = extractAgents({ ...manifest, raw: edit.raw });
        const parseProblem = parsedCheck.errors.find((e) => e.name === agentName);
        if (parseProblem) {
          return c.json({ error: parseProblem.error, code: 'invalid_config' }, 400);
        }
        // The four checks below run here on git. On the config volume the write
        // path runs each for every writer (check 3: a policy set change needs
        // `project.connector.write`, an environment change
        // `project.sandbox.write`, a newly held `project.config.automerge` that
        // action; check 4: the grant ceiling), with the same 403 for a person,
        // and holds an agent's change that fails one for a person (202, Config
        // Volume Plan P4.4).
        const checkedByStore = isVolumeVersion(manifest.commit);
        // Changing which policy set an agent runs under is a rule edit: a name, an inline set's content, or its accounts (`changedPolicySet`).
        const grantBefore = grantsByAgent(extractAgents(manifest)).get(agentName);
        const grantAfter = grantsByAgent(parsedCheck).get(agentName);
        // Any caller, a person included, gives the agent only Kortix permissions it holds: the rule of
        // `POST /agents/:name/grants`. On the config volume the write path asks it of every writer (check 4).
        const beyond = checkedByStore ? null : await kortixPermissionBeyondCaller(loaded.actor, projectId, grantBefore, grantAfter);
        if (beyond) {
          return c.json({ error: `You do not hold ${beyond} yourself, so you cannot give it to an agent.`, code: 'grant_exceeds_own_access', action: beyond }, 403);
        }
        if (!checkedByStore && grantAfter && changedPolicySet(grantBefore, grantAfter) !== null) {
          await assertProjectCapability(
            c,
            loaded.userId,
            loaded.row.accountId,
            projectId,
            PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE,
          );
        }
        // Moving the agent onto another environment can change what its sandbox reaches: the
        // permission an environment edit needs (`environments` in change-request-policy.ts).
        const environmentBefore = (manifest.raw.agents as Record<string, Record<string, unknown>> | undefined)?.[agentName]?.environment ?? null;
        if (!checkedByStore && (writtenBlock?.environment ?? null) !== environmentBefore) {
          await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SANDBOX_WRITE);
        }
        // A writer grants only what it holds, to this agent and to the `default` session (iam/agent-grant-ceiling.ts).
        if (!checkedByStore) await assertNoGrantEscalation(c, loaded.actor, projectId, grantsByAgent(extractAgents(manifest)), grantsByAgent(parsedCheck));
        // `project.config.automerge` lets the agent's change requests merge with
        // no review where the project flag `change_request_automerge` is on.
        // A save after which the agent newly holds it (an entry, a group
        // wildcard, or `*` / `all`) needs a caller, person or agent, who holds
        // it. A save that leaves what it holds unchanged asks nothing. The rule
        // runs whatever the flag says: the grant outlives the flag's value.
        if (
          !checkedByStore &&
          grantNewlyHolds(new Map(grantBefore ? [[agentName, grantBefore]] : []), new Map(grantAfter ? [[agentName, grantAfter]] : []), PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE)
        ) {
          await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE);
        }

        manifest.raw = edit.raw;
        const manifestPath = manifest.path || loaded.row.manifestPath || MANIFEST_FILENAME;

        // ONE atomic commit for every file the edit touches. Two sequential
        // single-file commits would let the second write fail AFTER the first
        // landed, stranding kortix.yaml and the agent's prompt file out of sync —
        // commitMultipleFilesToBranch (git/branches.ts) commits every file in one
        // tree/commit.
        const writes = manifestWrites(manifest, manifestPath);
        // The edited prompt file wins over its healed copy (a legacy manifest's first write).
        const files = [...writes.files.filter((file) => file.path !== edit.extraWrite?.path), ...(edit.extraWrite ? [edit.extraWrite] : [])];
        if (edit.promptRemove && !writes.deletes.includes(edit.promptRemove)) writes.deletes.push(edit.promptRemove);
        const message = edit.extraWrite || edit.promptRemove
          ? `chore: update agent ${agentName} + prompt`
          : `chore: update agent ${agentName} governance`;

        if (isVolumeVersion(manifest.commit)) {
          // Read from the config volume: saved there, on the version read.
          const saved = await saveConfigChange(writer, loaded.row, {
            files, removes: writes.deletes, base: manifest.commit, message, heldRead: manifest.held ?? null,
            named: [agentFilePath(manifestPath, agentName)],
          }, manifestPath);
          if (saved.held) {
            // Held for a person (P4.4): the block the change would save, and the change request.
            return c.json({ ok: true, agent: agentName, schema_version: 3, block: edit.responseBlock(manifest), ...saved.body }, 202);
          }
          if (!saved.ok && saved.conflict) throw new GitFileRevisionConflictError(manifestPath);
          if (!saved.ok) return c.json(saved.body, saved.status);
        } else {
          try {
            const gitProject = await withProjectGitAuth(loaded.row);
            await commitMultipleFilesToBranch(gitProject, {
              files,
              deletes: writes.deletes,
              alsoExpect: writes.alsoExpect,
              message: configCommitMessage(message),
              branch: loaded.row.defaultBranch,
              expectedFileRevision:
                manifest.revision === undefined
                  ? undefined
                  : {
                      path: manifestPath,
                      sha: manifest.revision,
                      candidatePaths: manifest.candidatePaths,
                    },
            });
          } catch (err) {
            if (err instanceof ManifestWriteRefusedError || err instanceof GitFileRevisionConflictError) throw err;
            if (isRemotePushPolicyRejection(err)) {
              return c.json(pushPolicyRejectedBody(loaded.row.defaultBranch), 409);
            }
            rethrowDatabaseError(err);
            return c.json(
              { error: `Failed to commit agent config: ${(err as Error).message || String(err)}` },
              502,
            );
          }
        }

        return c.json({
          ok: true,
          agent: agentName,
          // Wire constant: clients released before the one manifest format read it.
          schema_version: 3,
          block: edit.responseBlock(manifest),
        }, 200);
      };
      try {
        return await retryRevisionConflict(save);
      } catch (err) {
        if (err instanceof GitFileRevisionConflictError) return c.json({ error: err.message }, 409);
        throw err;
      }
    },
  );
}

type AgentConfigEditInput = {
  governance: AgentBlock;
  requestedFile: string | undefined;
  behavior: z.infer<typeof AgentBehaviorConfigSchema> | undefined;
};

type ManifestForEdit = Awaited<ReturnType<typeof loadManifestForEdit>>;

/** One validated agent edit, ready to commit: the next manifest, at most one more file, and the PUT response block. */
type AgentConfigEdit =
  | {
      ok: true;
      raw: Record<string, unknown>;
      extraWrite: { path: string; content: string } | null;
      /** The prompt file whose prompt went inline (`ParsedManifest.agentFiles`): removed unless anything else names it. */
      promptRemove: string | null;
      responseBlock: (manifest: ManifestForEdit) => object;
    }
  | { ok: false; status: 400 | 502; body: { error: string; code?: string; issues?: ManifestIssue[] } };

/**
 * Behavior and grants → the agent's kortix.yaml block, the prompt → its `prompt_file` (or inline).
 * A current prompt file `scope` hides reads as an absent one: the answer never repeats its text, and
 * a prompt sent for it is a write the route then refuses.
 */
async function prepareAgentConfigV3(
  row: Parameters<typeof withProjectGitAuth>[0],
  manifest: ManifestForEdit,
  agentName: string,
  input: AgentConfigEditInput,
  scope: PromptFileScope,
): Promise<AgentConfigEdit> {
  const current = readAgentBlockV2(manifest, agentName);
  if (!current.ok) return { ok: false, status: 400, body: { error: current.error, code: 'manifest_malformed' } };
  const currentBlock = current.block;
  let promptText: string | null;
  try {
    // At the version the manifest was read at, as the scope (`fileScope`): the version whose manifest names the file.
    promptText = await readPromptFileV3(row, manifest.commit ?? row.defaultBranch, currentBlock, scope);
  } catch (err) {
    rethrowDatabaseError(err);
    return { ok: false, status: 502, body: { error: `Failed to read the agent's prompt file: ${(err as Error).message || String(err)}` } };
  }
  const applied = applyAgentConfigV3(
    manifest,
    agentName,
    {
      governance: { ...input.governance, ...(input.requestedFile !== undefined ? { file: input.requestedFile } : {}) },
      behavior: input.behavior,
    },
    // Drive-style access: each agent is one file, its prompt inline.
    { inlinePrompt: manifest.agentFiles === true },
  );
  if (!applied.ok) return { ok: false, status: 400, body: { error: applied.error, code: 'invalid_config', ...boundedIssues(applied.issues) } };

  // An unchanged prompt file is not rewritten.
  const { promptWrite } = applied;
  const extraWrite = promptWrite && promptWrite.content !== promptText ? promptWrite : null;
  // A prompt that went inline leaves its file unless the manifest still names it (another agent, a command, a skill).
  const promptRemove = applied.promptRemove && !promptFileStillNeeded(applied.promptRemove, configReferences(applied.raw)) ? applied.promptRemove : null;
  return {
    ok: true,
    raw: applied.raw,
    extraWrite,
    promptRemove,
    responseBlock: (written) => {
      const read = readAgentBlockV2(written, agentName);
      const view = agentConfigViewV3((read.ok ? read.block : null) ?? {}, promptWrite?.content ?? promptText);
      return { ...view.governance, behavior: view.behavior };
    },
  };
}
