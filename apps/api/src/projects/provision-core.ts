import type { PreparedOwnGit } from './own-host-provision';
/**
 * The provisioning core behind `POST /v1/projects/provision`, extracted so a
 * second (streaming) route can share it instead of forking a second copy of
 * "make a repo, insert a row, seed it, roll back on failure". Two
 * implementations of that flow would diverge, and the one that diverges is
 * the one that leaves orphaned upstream repos.
 *
 * `runProvision` returns a plain `{ status, body }` instead of calling
 * `c.json(...)` directly, so it has no Hono-response dependency and either
 * route can turn the result into whatever wire format it needs (a single
 * JSON response for `/provision`, an SSE event for the streaming route).
 *
 * `emit` reports PHASES, not partial results. The JSON route ignores it — its
 * response shape is a contract (the CLI and `@kortix/sdk` depend on it) and
 * must not change. The streaming route (next) is the only real consumer.
 */
import {
  defaultManagedProviderId,
  getBackend,
  hasBackend,
  isRetiredManagedProvider,
  parseBasicAuthHeader,
  type GitConnectionRef,
  type GitHostBackend,
  type ProvisionedRepo,
  type UpstreamGit,
} from './git-backends';
import {
  type ManagedRepoSeedState,
  ManagedRepoSeedError,
  buildManagedRepoSeedState,
  pushSeedFiles,
  pushVerifiedSeed,
} from './managed-repo-seed';
import { normalizeStarterTemplateId } from './starter';
import { GitHubApiError } from './github';
import { GitHubPersonalAccountCreateUnsupportedError } from './lib/github-create-errors';
import { buildProjectSeedFiles, defaultAgentFromSeedFiles } from './seed-files';
import { remoteBranchExists } from './git';
import { configVolumeUnavailableBody, volumeReadUnavailable } from './config-source';
import { saveStarterConfigVersion } from './config-volume/starter';
import { startPathAccess } from './path-access-seed';
import { DriveStorageError } from '../drives/volumes';
import { pathAccessFoldsIn, resolveFeatureFlag } from '../feature-flags/registry';
import { config } from '../config';
import { logger as appLogger } from '../lib/logger';
import { db } from '../shared/db';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { getProjectMemberRole, grantProjectRole, projectCreationDenial } from './lib/access';
import {
  buildConnectionRef,
  getProjectGitConnection,
  getProjectGitRemote,
  resolveProjectGitAuth,
  upsertProjectGitConnection,
} from './lib/git';
import { renameAccountOfSoleProject } from './lib/workspace-name';
import {
  isWorkspaceOnePerAccountConflict,
  workspaceHasProjectBody,
  workspaceHasProjectDenial,
} from '../workspaces/one-project';
import {
  classifyProvisionReplay,
  findIdempotentProvision,
  isProvisionIdempotencyConflict,
  lookupProvisionByIdempotencyKey,
  provisionReplayResponse,
  readProvisionIdempotencyKey,
} from './lib/provision-idempotency';
import { normalizeProjectGlyph } from './lib/project-glyph';
import { normalizeProjectIcon } from './lib/project-icon';
import {
  PROJECT_NAME_MAX_LENGTH,
  type ProjectRow,
  normalizeString,
  serializeProject,
} from './lib/serializers';
import { setContextField } from '../lib/request-context';
import { kickProjectTemplatePrebuilds } from '../snapshots/builder';
import type { AccountRole, ProjectRole } from './access';
import type { AnalyticsSource } from '../middleware/analytics-source';
import { captureProductEvent } from '../shared/product-analytics';
import { recordAuditEvent } from '../shared/audit';
import { accountDataBoundary, dataBoundaryRefusal, enableAccountDataBoundary } from '../accounts/data-boundary';
import { isWorkspaceRegionId, offeredWorkspaceRegions, WORKSPACE_REGION_METADATA_KEY, type WorkspaceRegionId } from '../platform/services/sandbox-region';
import { INVALID_WORKSPACE_REGION_CODE } from './workspace-region';
import {
  type NewWorkspaceCaller,
  newWorkspaceCallerDenial,
  newWorkspaceConflict,
  resolveNewWorkspaceAccount,
} from './new-workspace';
import { deleteProjectRows, insertProjectRow, metadataMergeGitSeed, metadataMergeSubtree, type ProjectRowInsert, projectsView, updateProjectRows } from '../workspaces/rows';

/** The 400 body text for a create that still sends the removed `source_item_id`. */
export const SOURCE_ITEM_ID_REMOVED =
  'source_item_id is no longer supported: the marketplace was removed. Create the workspace without it.';

export const PROVISION_PHASES = [
  'validating',
  'creating_repository',
  'registering',
  'seeding',
] as const;

export type ProvisionPhase = (typeof PROVISION_PHASES)[number];
export type ProvisionEmit = (phase: ProvisionPhase) => void;

/**
 * The exact status codes `runProvision` can produce, matching both routes'
 * declared OpenAPI responses (`201` + `errors(400, 403, 409, 502, 503)`).
 * Kept as a literal union, not `number`, so `c.json(result.body,
 * result.status)` is checked against the route's declared responses instead
 * of a route silently casting the mismatch away with `as never`. 403 comes
 * from the new-workspace caller rule and each route's own `authorize()` gate.
 */
export type ProvisionResultStatus = 201 | 400 | 403 | 409 | 502 | 503;

export interface ProvisionResult {
  status: ProvisionResultStatus;
  body: unknown;
  /** Response headers the route must send, e.g. `Retry-After`. */
  headers?: Record<string, string>;
}

/**
 * Map a managed repository create failure to the provision answer.
 *
 * A GitHub rate limit (secondary limits block repository creation for minutes)
 * is `503` + `Retry-After` + `code: GITHUB_RATE_LIMITED`, so a caller can back
 * off for the time GitHub asked. Every other failure stays `502` with the
 * provider's reason, as before.
 */
export function createRepoFailureResult(error: unknown): ProvisionResult {
  const message = (error as Error)?.message || 'Failed to provision managed repo';
  // The instance backend is an App installed on a personal account, which can
  // never create a repository (`GitHubPersonalAccountCreateUnsupportedError`).
  // Deterministic for that owner, so it is a 409 with the typed code — a 502
  // reaches the browser as a 503 and reads as "managed git isn't set up".
  if (error instanceof GitHubPersonalAccountCreateUnsupportedError) {
    return { status: 409, body: { error: message, code: error.code } };
  }
  if (error instanceof GitHubApiError && error.retryAfterSeconds !== undefined) {
    return {
      status: 503,
      body: { error: message, code: 'GITHUB_RATE_LIMITED', retry_after_seconds: error.retryAfterSeconds },
      headers: { 'Retry-After': String(error.retryAfterSeconds) },
    };
  }
  return { status: 502, body: { error: message } };
}

/** The request body and the caller's account scope; built by the route (`buildProvisionContext`). */
export interface ProvisionContext {
  body: Record<string, unknown>;
  ownGit?: PreparedOwnGit;
  scope: { userId: string; accountId: string; accountRole: AccountRole };
  /** The request checks, when the route already ran them (a new workspace validates before it picks an account). */
  validated?: ProvisionRequest;
  /** `new_workspace: true`: the account is this project's workspace, and takes its name. */
  newWorkspace?: boolean;
  /**
   * The project row's id, instead of a fresh random one. Only Set up of a
   * project-less workspace passes it (`POST /v1/workspaces/:id/setup`):
   * project_id = workspace_id, so the workspace keeps its id (design.md §3.2 C1).
   */
  projectId?: string;
  /**
   * A workspace an eval trial runs in (`projects/evals/trial-workspace.ts`):
   * no template prebuild (the trial's sessions boot the agent's own sandbox)
   * and no `project_created` product event (nobody created a project).
   */
  evalTrial?: boolean;
  /** The client that asked (`web`, `desktop`, `mobile`, `cli`, …), for the `project_created` event. */
  source?: AnalyticsSource;
  /**
   * Called once the create is past its replay and one-project checks, before
   * any upstream write: the project id is reserved for this attempt. The
   * stream puts it on every later phase frame, so a client can act on the
   * account (the signup trial Checkout, KRTX-5522) while the rest runs.
   */
  onAccepted?: (projectId: string) => void;
}

/** The 400 code for a `data_boundary` other than `'eu'` or null. */
export const INVALID_DATA_BOUNDARY_CODE = 'invalid_data_boundary';

/**
 * `data_boundary` on a new workspace: `'eu'` starts the workspace inside the
 * EU data boundary (accounts/data-boundary.ts). Absent or null: off.
 */
function requestedDataBoundary(body: Record<string, unknown>): { boundary: 'eu' | null } | { result: ProvisionResult } {
  const value = body.data_boundary ?? body.dataBoundary ?? null;
  if (value === null || value === 'eu') return { boundary: value };
  return {
    result: {
      status: 400,
      body: { error: "data_boundary must be 'eu' or null", code: INVALID_DATA_BOUNDARY_CODE },
    },
  };
}

/**
 * `data_boundary` on a provision into an EXISTING account (an API key, or a
 * named account that has no project yet): refused, never ignored. The switch
 * of an existing account changes only through `PATCH
 * /v1/accounts/:id/data-boundary`, which checks who may change it and what
 * blocks it.
 */
export function dataBoundaryOnExistingAccount(body: Record<string, unknown>): ProvisionResult | null {
  const value = body.data_boundary ?? body.dataBoundary ?? null;
  if (value === null) return null;
  return {
    status: 400,
    body: {
      error: 'data_boundary applies only to a new workspace. Turn the EU data boundary on in Workspace settings → General instead.',
      code: INVALID_DATA_BOUNDARY_CODE,
    },
  };
}

/**
 * `region` on a create: where the new workspace's Files and sessions run
 * (projects/workspace-region.ts). Absent or null: the deployment default.
 * Refused with 400 when this deployment does not offer it, and with 403
 * `data_boundary` for `us` when the workspace keeps its data in the EU: the
 * request's own `data_boundary: 'eu'`, or the existing account's switch.
 */
export async function workspaceRegionRefusal(
  body: Record<string, unknown>,
  input: { boundary: 'eu' | null; accountId?: string },
): Promise<ProvisionResult | null> {
  const value = body.region ?? null;
  if (value === null) return null;
  const offered = offeredWorkspaceRegions();
  if (!isWorkspaceRegionId(value) || !offered.some((r) => r.id === value)) {
    return {
      status: 400,
      body: { error: `region must be one of: ${offered.map((r) => `'${r.id}'`).join(', ')}`, code: INVALID_WORKSPACE_REGION_CODE },
    };
  }
  if (value === 'us') {
    const boundary = input.boundary ?? (input.accountId ? await accountDataBoundary(input.accountId) : null);
    if (boundary) return { status: 403, body: { ...dataBoundaryRefusal('sandbox_region') } };
  }
  return null;
}

/**
 * Turns the EU data boundary on for a new workspace's account before it holds
 * a project: before its Files, config volume or first sandbox exist, so each
 * is created in the EU and nothing can block the switch. Only while the
 * account has no project yet: a replay of a create that already provisioned
 * keeps the first create's choice (the idempotency key names the attempt, not
 * the payload). Audited like the switch (`account.data_boundary.enable`).
 */
async function startInsideDataBoundary(accountId: string, userId: string): Promise<ProvisionResult | null> {
  const [project] = await db.select({ projectId: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, accountId)).limit(1);
  if (project) return null;
  const { before, blockers } = await enableAccountDataBoundary(accountId);
  if (blockers.length) {
    // A new account holds nothing outside the EU; this answers what the switch would.
    return {
      status: 409,
      body: { error: 'The EU data boundary cannot turn on for this workspace.', code: 'data_boundary_blocked', blockers },
    };
  }
  if (before !== 'eu') {
    await recordAuditEvent({
      accountId,
      actorUserId: userId,
      action: 'account.data_boundary.enable',
      resourceType: 'account',
      resourceId: accountId,
      before: { data_boundary: null },
      after: { data_boundary: 'eu' },
    });
  }
  return null;
}

/**
 * The context for `new_workspace: true`. The request checks run FIRST, so an
 * invalid name or `data_boundary` never creates an account; then the account
 * is picked or created (`./new-workspace.ts`). The caller is that account's
 * owner. `data_boundary: 'eu'` turns the switch on before anything is
 * provisioned into the account.
 */
export async function buildNewWorkspaceProvisionContext(
  body: Record<string, unknown>,
  caller: NewWorkspaceCaller,
  ownGit?: PreparedOwnGit,
): Promise<{ result: ProvisionResult } | { ctx: ProvisionContext }> {
  const denial = newWorkspaceCallerDenial(caller);
  if (denial) return { result: denial };
  const conflict = newWorkspaceConflict(body);
  if (conflict) return { result: conflict };
  const boundary = requestedDataBoundary(body);
  if ('result' in boundary) return boundary;
  const regionRefused = await workspaceRegionRefusal(body, { boundary: boundary.boundary });
  if (regionRefused) return { result: regionRefused };
  const validated = await validateProvisionRequest(body, ownGit);
  if ('result' in validated) return validated;
  const delegationDenied = await ownGit?.delegationDenial?.();
  if (delegationDenied) return { result: delegationDenied };
  const account = await resolveNewWorkspaceAccount(caller, validated.request.name, validated.request.idempotencyKey);
  if (!account.ok) return { result: account.result };
  setContextField('accountId', account.accountId);
  if (boundary.boundary) {
    const refused = await startInsideDataBoundary(account.accountId, caller.userId);
    if (refused) return { result: refused };
  }
  return {
    ctx: {
      body,
      scope: { userId: caller.userId, accountId: account.accountId, accountRole: 'owner' },
      validated: validated.request,
      ownGit,
      newWorkspace: true,
    },
  };
}

/**
 * The caller's REAL access on a project that POST /provision is replaying.
 *
 * The create path can hard-code `manager` because it has just called
 * `grantProjectRole`. A replay cannot: that grant is written only on the create
 * path, so a second account admin replaying another admin's key holds no
 * `project_members` row at all. `projectRole` is therefore looked up rather
 * than assumed.
 *
 * `effectiveRole` is `manager` by derivation, not by assumption: reaching a
 * replay required `authorize(…, ACCOUNT_ACTIONS.PROJECT_CREATE)` to pass, which
 * means the caller is an owner or admin of the account, and `lib/access.ts`
 * maps owner/admin to `manager` regardless of the project grant.
 */
async function provisionReplayAccess(
  projectId: string,
  userId: string,
): Promise<{ projectRole: ProjectRole | null; effectiveRole: ProjectRole }> {
  return {
    projectRole: await getProjectMemberRole(projectId, userId),
    effectiveRole: 'manager',
  };
}

// Managed-git "Create project": provisions a repo on the managed backend +
// scoped per-project push token, optionally seeds the starter (web flow), and
// registers the project.
// Used by the web "Create project" button and `kortix ship` when a working tree
// has no `origin` remote. BYO-repo projects go through POST / and /create-repo.
// With no managed git backend and config volumes on, the project gets no
// repository: its config lives in its config volume (`provisionWithoutRepository`).
export async function runProvision(ctx: ProvisionContext, emit: ProvisionEmit): Promise<ProvisionResult> {
  emit('validating');
  const { body, scope } = ctx;
  const delegationDenied = await ctx.ownGit?.delegationDenial?.(scope.accountId, scope.accountRole);
  if (delegationDenied) return delegationDenied;

  const validated = ctx.validated
    ? { request: ctx.validated }
    : await validateProvisionRequest(body, ctx.ownGit, { evalTrial: ctx.evalTrial === true });
  if ('result' in validated) return validated.result;
  const { request } = validated;
  const { provider, backend, name, starterTemplate } = request;

  // Managed repo name = a readable slug from the display name + the project's
  // UUID, so managed repos under the shared org NEVER collide (two projects can
  // share a name). We generate the project id up front to bake it into the repo
  // name and reuse it as the project row id.
  const projectId = ctx.projectId ?? randomUUID();
  const baseSlug = (
    name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') ||
    'kortix-project'
  ).slice(0, 40);
  const repoSlug = `${baseSlug}-${projectId}`;
  const defaultBranch = normalizeString(body.default_branch ?? body.defaultBranch) ?? 'main';

  const replayed = await replayOrEnforceProjectQuota(ctx, request.idempotencyKey);
  if (replayed) return replayed;
  ctx.onAccepted?.(projectId);

  if (request.withoutRepository) return provisionWithoutRepository(emit, ctx, request, { projectId, repoSlug, defaultBranch });

  const created = await createManagedRepo(emit, request, scope, projectId, repoSlug, defaultBranch);
  if ('result' in created) return created.result;
  const { provisioned } = created;

  const authMethod = ctx.ownGit ? 'oauth' : provider === 'github' ? 'github_app' : 'managed';
  const now = new Date();

  // A PROJECT ALWAYS HAS A MANIFEST. Seeding is the DEFAULT, not an opt-in.
  //
  // `seed_starter` chooses WHO supplies the scaffold — the server here, or a
  // client that is about to push its own `kortix init` output — never WHETHER
  // the project gets one. It used to default to false, so a caller who said
  // nothing (a bare `POST /v1/projects/provision`, an agent, any integration)
  // got a repo with no kortix.yaml, no agents and no skills, and only the
  // explicit call recorded it. See ./managed-repo-seed.ts for the full rule.
  //
  // The one opt-out is an EXPLICIT `seed_starter: false` (`kortix ship`, which
  // pushes its own history with a plain non-force push that a seeded repo would
  // reject). Even that records `expected: true` with `client_owns_first_commit`,
  // so the row names the client, not emptiness, as the repo's first commit.
  //
  // Resolved BEFORE the insert so the row records the INTENT: a crash between
  // the insert and a verified seed leaves `{ expected: true, seeded: false }`,
  // and the provision's own seed rollback (a failed seed deletes the repo and
  // the row) is what keeps that state transient.
  const clientOwnsFirstCommit = body.seed_starter === false || body.seedStarter === false;
  const seedStarter = ctx.ownGit ? !ctx.ownGit.imported : !clientOwnsFirstCommit;
  const initialSeedState = buildManagedRepoSeedState(
    (seedStarter || ctx.ownGit)
      ? { seeded: false, expected: true, reason: 'pending', at: now.toISOString(), template: starterTemplate }
      : { seeded: false, expected: true, reason: 'client_owns_first_commit', at: now.toISOString(), template: starterTemplate },
  );

  const inserted = await insertProvisionedProject(emit, request, scope, {
    projectId,
    defaultBranch,
    provisioned,
    authMethod,
    initialSeedState,
    now,
  });
  if ('result' in inserted) return inserted.result;
  const { row } = inserted;
  setContextField('projectId', row.projectId);

  try {
    await grantProjectRole({
      accountId: scope.accountId,
      projectId: row.projectId,
      userId: scope.userId,
      role: 'manager',
      grantedBy: scope.userId,
    });
    const bindConnection = async () => { await upsertProjectGitConnection({
      accountId: scope.accountId,
      projectId: row.projectId,
      provider,
      repoUrl: provisioned.upstreamUrl,
      upstreamUrl: provisioned.upstreamUrl,
      managed: !ctx.ownGit,
      repoOwner: provisioned.repoOwner,
      repoName: provisioned.repoName,
      externalRepoId: provisioned.externalRepoId,
      defaultBranch: provisioned.defaultBranch,
      authMethod,
      installationId: provisioned.installationId,
      credentialRef: provisioned.credentialRef,
      visibility: ctx.ownGit?.visibility ?? 'private',
      status: 'connected',
      // `seeded: false` used to be hard-coded here and never updated, so the
      // connection row claimed every project was unseeded — including seeded
      // ones. Record the seed INTENT instead; the authoritative, updated state
      // lives on `projects.metadata.git.seed` (see managed-repo-seed.ts).
      metadata: { seed_expected: initialSeedState.expected, ...ctx.ownGit?.metadata },
    }); };
    if (ctx.ownGit) await ctx.ownGit.bind(bindConnection);
    else await bindConnection();
    const connRef = buildConnectionRef(
      row,
      getProjectGitRemote(row, await getProjectGitConnection(row.projectId)),
    );

    // Resolve a push credential for seeding / the CLI's first push. The managed
    // GitHub backend mints an installation token.
    let internalPushToken = provisioned.initialToken;
    let exportablePushToken = ctx.ownGit ? null : provisioned.initialToken;
    if (!internalPushToken) {
      const resolved = await resolveProjectGitAuth(row);
      internalPushToken = resolved.auth?.token ?? null;
      exportablePushToken = resolved.authSource === 'pat'
        ? null
        : resolved.auth?.token ?? null;
    }
    const writeUpstream = internalPushToken
      ? backend.buildUpstream(connRef, internalPushToken, 'write')
      : null;
    const exportableCredential = exportablePushToken
      ? parseBasicAuthHeader(
          backend.buildUpstream(connRef, exportablePushToken, 'write').headers.Authorization,
        )
      : null;

    const seeding = await seedProvisionedRepo(emit, request, scope, {
      seedStarter,
      repoSlug,
      now,
      row,
      provisioned,
      connRef,
      writeUpstream,
      internalPushToken,
    });
    if ('result' in seeding) return seeding.result;
    const { seeded } = seeding;

    if (seeded && !ctx.evalTrial) {
      kickProjectTemplatePrebuilds(
        {
          projectId: row.projectId,
          repoUrl: writeUpstream?.url ?? row.repoUrl,
          defaultBranch: row.defaultBranch,
          manifestPath: row.manifestPath,
          gitAuthToken: internalPushToken,
          gitAuthHeaders: writeUpstream?.headers ?? {},
        },
        { accountId: scope.accountId, source: 'project-create' },
      );
    }

    // Workspace name = account name = project name. A reused empty account
    // still carries its old name ("Ada's workspace"); the new workspace's
    // account takes the project's.
    if (ctx.newWorkspace) await renameAccountOfSoleProject(row, row.name);

    if (ctx.ownGit) {
      const state = buildManagedRepoSeedState({ seeded: true, expected: true, reason: 'seeded', at: new Date().toISOString(), template: starterTemplate });
      // The seed step skipped its own write for own-host, so persist its default_agent here too.
      const defaultAgent = row.metadata?.default_agent;
      await updateProjectRows(eq(projectsView.projectId, row.projectId), {
        metadata: metadataMergeGitSeed(state, typeof defaultAgent === 'string' ? { default_agent: defaultAgent } : {}),
        updatedAt: new Date(),
      });
      row.metadata = { ...row.metadata, git: { ...((row.metadata?.git as Record<string, unknown>) ?? {}), seed: state } };
    }

    if (!ctx.evalTrial) captureProductEvent({
      userId: scope.userId,
      accountId: scope.accountId,
      event: 'project_created',
      dedupeKey: row.projectId,
      properties: {
        project_id: row.projectId,
        // The starter is normalized to a default; only a named one is a template.
        origin: ((ctx.body as Record<string, unknown>).starter_template ?? (ctx.body as Record<string, unknown>).starterTemplate)
          ? 'template'
          : 'blank',
        provider: String(provider),
        starter_template: starterTemplate ? String(starterTemplate) : null,
        seeded,
        ...(ctx.source ? { source: ctx.source } : {}),
      },
    });

    return {
      status: 201,
      body: {
        ...serializeProject(row, { projectRole: 'manager', effectiveRole: 'manager' }),
        push_token: exportablePushToken,
        git_username: exportableCredential?.username ?? null,
        repo_id: provisioned.externalRepoId,
        seeded,
      },
    };
  } catch (error) {
    if (!ctx.ownGit) throw error;
    await deleteProjectRows(eq(projectsView.projectId, row.projectId));
    return { status: 502, body: { error: 'Unable to complete own-host project configuration' } };
  }
}

/**
 * A project with no repository (Config Volume Plan P7.4): the row, the
 * caller's manager role, then the config volume with the starter's config as
 * its first version (`config-volume/starter.ts`). No repository, connection
 * row, token, mirror or template prebuild. A failure after the insert removes
 * the row; the removal queues the volume's deletion. The answer is 503
 * `config_volume_unavailable` for a Platinum outage, 403 with Platinum's code
 * for a Platinum limit, else 502 `config_volume_seed_failed`.
 */
async function provisionWithoutRepository(
  emit: ProvisionEmit,
  ctx: ProvisionContext,
  request: ProvisionRequest,
  { projectId, repoSlug, defaultBranch }: { projectId: string; repoSlug: string; defaultBranch: string },
): Promise<ProvisionResult> {
  const { scope } = ctx;
  const { name, starterTemplate } = request;
  const now = new Date();
  const inserted = await insertProvisionedProject(emit, request, scope, {
    projectId,
    defaultBranch,
    provisioned: null,
    authMethod: null,
    // Pending until the version is saved: a replay inside the window answers 409 provision_in_flight.
    initialSeedState: buildManagedRepoSeedState({ seeded: false, expected: true, reason: 'pending', at: now.toISOString(), template: starterTemplate }),
    now,
  });
  if ('result' in inserted) return inserted.result;
  const { row } = inserted;
  setContextField('projectId', row.projectId);

  emit('seeding');
  try {
    await grantProjectRole({ accountId: scope.accountId, projectId: row.projectId, userId: scope.userId, role: 'manager', grantedBy: scope.userId });
    // Created on the config volume, so with Drive-style access (the fold, A8.5): the starter is saved with each agent
    // in its own file, and the workspace starts closed to everyone but its admins and its creator (AD55). Not under
    // the kill switch, nor when an operator stored it off.
    const switched = resolveFeatureFlag(row.metadata, 'config_volume') && pathAccessFoldsIn(row.metadata);
    // One tree needs Drive-style access, which this create stores below.
    const oneTree = switched && resolveFeatureFlag({ experimental: { ...((row.metadata?.experimental as Record<string, unknown>) ?? {}), path_access: true } }, 'config_one_tree');
    const starter = await saveStarterConfigVersion({
      accountId: scope.accountId,
      projectId: row.projectId,
      projectName: name,
      repoFullName: repoSlug,
      template: starterTemplate,
      manifestPath: row.manifestPath,
      splitAgents: switched,
      oneTree,
    });
    if (switched) await startPathAccess(row, scope.userId);
    // Stored: its files are where one tree keeps them, whatever the default becomes later.
    if (oneTree) await updateProjectRows(eq(projectsView.projectId, row.projectId), { metadata: metadataMergeSubtree('experimental', { config_one_tree: true }) });
    const seed = buildManagedRepoSeedState({ seeded: true, expected: true, reason: 'seeded', at: new Date().toISOString(), template: starterTemplate });
    const defaultAgent = starter.defaultAgent ? { default_agent: starter.defaultAgent } : {};
    await updateProjectRows(eq(projectsView.projectId, row.projectId), { metadata: metadataMergeGitSeed(seed, defaultAgent), updatedAt: new Date() });
    row.metadata = { ...row.metadata, ...defaultAgent, git: { ...((row.metadata?.git as Record<string, unknown>) ?? {}), seed } };
    // Publish the version's config release before the first session asks.
    void import('./lib/config-convergence-triggers')
      .then((triggers) => triggers.notifyConfigVersionSaved(row.projectId, starter.versionId, 'provision'))
      .catch(() => {});
  } catch (error) {
    appLogger.error('[projects] provision without a repository rolled back', {
      projectId: row.projectId,
      accountId: scope.accountId,
      error: error instanceof Error ? error.message : String(error),
    });
    await deleteProjectRows(eq(projectsView.projectId, row.projectId)).catch((deleteError) => {
      appLogger.error(`[projects] provision rollback left the project row project=${row.projectId}`, {
        error: deleteError instanceof Error ? deleteError.message : String(deleteError),
      });
    });
    const unavailable = volumeReadUnavailable(row.projectId, error);
    if (unavailable) return { status: 503, body: configVolumeUnavailableBody(unavailable), headers: { 'Retry-After': '10' } };
    // A Platinum limit (the volume count of a free Platinum plan) is a refusal
    // a retry cannot outlast: 403 with its code and numbers, as the Files
    // routes answer it. Anything else stays in the log.
    if (error instanceof DriveStorageError && error.status === 403) {
      return { status: 403, body: { error: platinumLimitMessage(error), code: error.code ?? 'config_volume_seed_failed', ...(error.detail ?? {}) } };
    }
    return { status: 502, body: { error: 'The config volume of the new workspace could not be created.', code: 'config_volume_seed_failed' } };
  }

  if (ctx.newWorkspace) await renameAccountOfSoleProject(row, row.name);
  captureProductEvent({
    userId: scope.userId,
    accountId: scope.accountId,
    event: 'project_created',
    dedupeKey: row.projectId,
    properties: {
      project_id: row.projectId,
      origin: ((ctx.body as Record<string, unknown>).starter_template ?? (ctx.body as Record<string, unknown>).starterTemplate) ? 'template' : 'blank',
      // No git provider: the config lives in the config volume.
      provider: 'none',
      starter_template: starterTemplate ? String(starterTemplate) : null,
      seeded: true,
      ...(ctx.source ? { source: ctx.source } : {}),
    },
  });
  return {
    status: 201,
    body: {
      ...serializeProject(row, { projectRole: 'manager', effectiveRole: 'manager' }),
      push_token: null,
      git_username: null,
      repo_id: null,
      seeded: true,
    },
  };
}

/**
 * The text of a Platinum limit on a create with no repository. The volume
 * count (3 on a free Platinum plan) says what frees it; any other limit keeps
 * the Files text.
 */
function platinumLimitMessage(error: DriveStorageError): string {
  const detail = error.detail;
  if (detail?.limit !== 'volumes') return error.message;
  const numbers = detail.max !== undefined && detail.used !== undefined ? ` (${detail.used} of ${detail.max})` : '';
  return `This instance holds its most Platinum volumes${numbers}. Delete a workspace or move the Platinum organization to a paid plan, then try again.`;
}

/** What a provision request resolved to once every check passed. */
interface ProvisionRequest {
  provider: string;
  backend: GitHostBackend;
  name: string;
  idempotencyKey: string | null;
  icon: string | null;
  iconGlyph: ReturnType<typeof normalizeProjectGlyph>;
  /** The region the create asked for (validated by {@link workspaceRegionRefusal}); null = the deployment default. */
  region: WorkspaceRegionId | null;
  starterTemplate: ReturnType<typeof normalizeStarterTemplateId>;
  ownGit?: PreparedOwnGit;
  /** True: no managed git backend, and the project is created with no repository ({@link servesWithoutRepository}). */
  withoutRepository: boolean;
}

/**
 * True when a create on a server with no managed git backend makes a project
 * with no repository, served from its config volume (Config Volume Plan P7.4).
 * Config volumes serve a new project: `config_volume` resolves on with no
 * stored choice (`PLATINUM_API_KEY` set, `KORTIX_CONFIG_VOLUMES=on`). And the
 * request asks for no git: no `provider`, not `seed_starter: false` (`kortix
 * ship` pushes its own history), not an eval trial (it commits its task files
 * with git). A request with own git never gets here: its backend is always
 * configured (`own-host-provision.ts`).
 */
function servesWithoutRepository(body: Record<string, unknown>, evalTrial: boolean): boolean {
  if (evalTrial || normalizeString(body.provider)) return false;
  if (body.seed_starter === false || body.seedStarter === false) return false;
  return resolveFeatureFlag(null, 'config_volume');
}

/** The request checks. They all run before anything is created upstream. */
async function validateProvisionRequest(
  body: Record<string, unknown>,
  ownGit?: PreparedOwnGit,
  opts: { evalTrial?: boolean } = {},
): Promise<{ result: ProvisionResult } | { request: ProvisionRequest }> {
  // Managed-git provider, provider-agnostic via the backend registry. GitHub is
  // the default + only active managed backend. Forgejo / Artifacts slot in here
  // as drop-ins.
  //
  // `defaultManagedProviderId()` — never `process.env.MANAGED_GIT_PROVIDER`
  // directly: a retired backend must not be selectable by a deployed env bundle
  // (see registry.ts). A caller naming one explicitly is refused for the same
  // reason; EXISTING repos on it keep working through their connection row.
  if (body.git !== undefined && !ownGit) return { result: { status: 400, body: { error: 'git requires an authorized source workspace' } } };
  const provider = ownGit?.provider ?? normalizeString(body.provider) ?? defaultManagedProviderId();
  if (!ownGit && !hasBackend(provider)) {
    return { result: { status: 400, body: { error: `Unsupported managed git provider "${provider}"` } } };
  }
  if (isRetiredManagedProvider(provider)) {
    return {
      result: {
        status: 400,
        body: {
          error: `Managed git provider "${provider}" is retired — new repositories are provisioned on github`,
        },
      },
    };
  }
  const backend = ownGit?.backend ?? getBackend(provider);
  const withoutRepository = !(await backend.isConfigured());
  if (withoutRepository && !servesWithoutRepository(body, opts.evalTrial === true)) {
    return {
      result: {
        status: 503,
        body: { error: `Managed git provider "${provider}" is not configured on this server` },
      },
    };
  }

  const name = normalizeString(body.name) ?? normalizeString(body.project_name ?? body.projectName);
  if (!name) return { result: { status: 400, body: { error: 'name is required' } } };
  if (!/^[a-zA-Z0-9._ -]+$/.test(name)) {
    return {
      result: {
        status: 400,
        body: { error: 'name must contain only letters, numbers, spaces, hyphens, underscores or dots' },
      },
    };
  }
  // The column is varchar(255); without this check an over-long name (users
  // paste whole task prompts here) passes the charset regex, provisions the
  // upstream repo, then dies on the DB insert — a 500 plus an orphaned managed
  // repo per retry. Reject BEFORE anything is created upstream.
  if (name.length > PROJECT_NAME_MAX_LENGTH) {
    return {
      result: {
        status: 400,
        body: { error: `name must be ${PROJECT_NAME_MAX_LENGTH} characters or fewer` },
      },
    };
  }

  // Caller-supplied dedupe token. Parsed with the other request validation —
  // a malformed key is a 400, never a silent downgrade to "no key", because a
  // caller that believes it is protected against duplicates must not be
  // quietly unprotected. The LOOKUP happens further down, next to the quota
  // check and before anything exists upstream.
  const idempotency = readProvisionIdempotencyKey(body);
  if (!idempotency.ok) return { result: { status: 400, body: { error: idempotency.error } } };
  const idempotencyKey = idempotency.key;

  // Optional per-project emoji from the create-project modal. Invalid values
  // degrade to no icon rather than failing the create — the project matters,
  // the decoration does not.
  const icon = normalizeProjectIcon(body.icon);

  // Same degrade-don't-fail rule as the icon above. If both arrive, the glyph
  // wins and the emoji is dropped — a project shows one icon, and picking the
  // winner here keeps the INSERT free of the delete-the-other logic that the
  // PATCH path needs.
  const iconGlyph = normalizeProjectGlyph(body.icon_glyph);

  // "Clone a marketplace project" was removed with the marketplace
  // (2026-11-20). Refuse the field instead of ignoring it: an ignored id would
  // quietly create a blank workspace the caller did not ask for.
  if (normalizeString(body.source_item_id ?? body.sourceItemId)) {
    return { result: { status: 400, body: { error: SOURCE_ITEM_ID_REMOVED } } };
  }
  const starterTemplate = normalizeStarterTemplateId(
    body.starter_template ?? body.starterTemplate,
  );
  return {
    request: {
      provider,
      backend,
      name,
      idempotencyKey,
      icon,
      iconGlyph,
      region: isWorkspaceRegionId(body.region) ? body.region : null,
      starterTemplate,
      ownGit,
      withoutRepository,
    },
  };
}

function inFlightAnswer(): ProvisionResult {
  return {
    status: 409,
    body: { error: 'Another provision with this idempotency_key is in flight', code: 'provision_in_flight' },
  };
}

async function replayAnswer(project: ProjectRow | null, userId: string): Promise<ProvisionResult | null> {
  const ownHostPending = Boolean((project?.metadata?.git as Record<string, unknown> | undefined)?.hosting_connection_id);
  const replay = classifyProvisionReplay(project, Date.now(), ownHostPending ? Number.POSITIVE_INFINITY : undefined);
  if (replay.kind === 'in_flight') {
    // The first call is between its INSERT and its seed rollback, so its row
    // may still be deleted. Handing back its project_id here would be a 201
    // carrying an id that stops existing seconds later — worse than the loud
    // 502 the caller would have got without a key. Tell them to retry instead.
    return inFlightAnswer();
  }
  if (replay.kind === 'replay') {
    setContextField('projectId', replay.project.projectId);
    return {
      status: 201,
      body: provisionReplayResponse(
        replay.project,
        await provisionReplayAccess(replay.project.projectId, userId),
      ),
    };
  }
  return null;
}

/** Replay the project an idempotency key already made, or refuse an account at its quota. */
async function replayOrEnforceProjectQuota(
  ctx: ProvisionContext,
  idempotencyKey: string | null,
): Promise<ProvisionResult | null> {
  const { scope } = ctx;
  // IDEMPOTENCY — MUST STAY ABOVE `backend.createRepo`. Provision mints a
  // brand-new managed repo per call, so a repeat (a reload, a second tab, a
  // retry after a lost response) used to create a genuine duplicate project
  // with its own upstream repo. A caller that sends the same `idempotency_key`
  // for every attempt at one logical create gets the project the first attempt
  // made. Below `createRepo` this check would be worthless: the repo would
  // already exist upstream and deduping afterwards leaves it orphaned.
  //
  // It also runs before the quota check on purpose — a retry must not be
  // refused by the very project it is asking us to return.
  //
  // Unkeyed provision is unchanged: no key means no query, and creating a
  // second project with the same NAME still works. The quota check stays a
  // straight count — there is still no repoUrl to treat as an idempotent
  // re-link.
  //
  // NON-GOAL, stated so callers can rely on it: the key is NOT a fingerprint of
  // the request. It identifies the ATTEMPT, not the payload. The same key with
  // a different `name` or `starter_template` returns the
  // FIRST project, silently ignoring the new payload. Clients must therefore
  // mint a fresh key per distinct create, and reuse one only across retries of
  // the same create.
  const alreadyProvisioned = await findIdempotentProvision(
    lookupProvisionByIdempotencyKey,
    scope.accountId,
    idempotencyKey,
  );
  // Preflight stamps even pending rows; the insert-race caller only stamps a settled replay.
  if (alreadyProvisioned) setContextField('projectId', alreadyProvisioned.projectId);
  const answer = await replayAnswer(alreadyProvisioned, scope.userId);
  if (answer) return answer;

  // 409 `workspace_has_project` (the account already holds its one active
  // project) — the body `enforceProjectQuota` sends (`lib/project-quota.ts`).
  // Above `createRepo`, so a refused create mints no repo.
  const denial = await projectCreationDenial(scope.accountId);
  if (denial) return denial;
  return null;
}

/** Create the managed repository upstream. */
async function createManagedRepo(
  emit: ProvisionEmit,
  { provider, backend }: ProvisionRequest,
  scope: ProvisionContext['scope'],
  projectId: string,
  repoSlug: string,
  defaultBranch: string,
): Promise<{ result: ProvisionResult } | { provisioned: ProvisionedRepo }> {
  emit('creating_repository');
  try {
    const provisioned = await backend.createRepo({
      accountId: scope.accountId,
      projectId,
      slug: repoSlug,
      defaultBranch,
      isPrivate: true,
    });
    return { provisioned };
  } catch (error) {
    // Loud, structured, and BEFORE the 502: this was silent from 2026-08-30 to
    // 2026-09-07 while every prod provision died here (a rotated managed-git
    // PAT without Administration:write → GitHub 403). Only the response body
    // carried the reason, and the edge worker of the day replaced that body
    // with a maintenance page. The log line is what Better Stack alerts on.
    const message = (error as Error).message || 'Failed to provision managed repo';
    appLogger.error('[projects] provision create_repo failed', {
      stage: 'create_repo',
      provider,
      projectId,
      accountId: scope.accountId,
      slug: repoSlug,
      // NOT `message`: that key is the log line's own text, so the provider's
      // reason was overwritten and never reached Better Stack (2026-09-16).
      error: message,
      ...(error instanceof GitHubApiError && error.retryAfterSeconds !== undefined
        ? { retry_after_seconds: error.retryAfterSeconds }
        : {}),
    });
    return { result: createRepoFailureResult(error) };
  }
}

/**
 * Delete the managed repo a refused INSERT minted. The DELETE MUST LEAVE A
 * RECORD EITHER WAY: this path exists to prevent an orphaned managed repo, so a
 * failure that logs nothing turns "no orphan is left behind" into a claim
 * nobody can check. `stage` names the race that lost.
 */
async function deleteMintedRepo(
  backend: ProvisionRequest['backend'],
  provider: ProvisionRequest['provider'],
  provisioned: ProvisionedRepo,
  orphanContext: string,
  stage: 'idempotency_race' | 'workspace_has_project',
): Promise<void> {
  if (!provisioned.repoOwner || !provisioned.repoName) {
    // git-backends/github.ts `deleteRepo` returns silently without an owner
    // and name — the repo would survive with no trace of why.
    console.error(
      `[projects] ORPHANED MANAGED REPO — provision cannot delete the repo it minted, the ` +
        `backend ref has no owner/name ${orphanContext} stage=${stage}`,
    );
    return;
  }
  try {
    await backend.deleteRepo({
      provider,
      upstreamUrl: provisioned.upstreamUrl,
      externalRepoId: provisioned.externalRepoId,
      repoOwner: provisioned.repoOwner,
      repoName: provisioned.repoName,
      installationId: provisioned.installationId,
      credentialRef: provisioned.credentialRef,
      defaultBranch: provisioned.defaultBranch,
      managed: true,
      metadata: {},
    } satisfies GitConnectionRef);
  } catch (deleteError) {
    console.error(
      `[projects] ORPHANED MANAGED REPO — provision failed to delete the repo it minted ` +
        `${orphanContext} stage=${stage}:`,
      deleteError instanceof Error ? deleteError.message : deleteError,
    );
  }
}

/** Insert the project row. The loser of an idempotency-key race deletes the repo it minted. */
async function insertProvisionedProject(
  emit: ProvisionEmit,
  { provider, backend, name, idempotencyKey, icon, iconGlyph, region, ownGit }: ProvisionRequest,
  scope: ProvisionContext['scope'],
  {
    projectId,
    defaultBranch,
    provisioned,
    authMethod,
    initialSeedState,
    now,
  }: {
    projectId: string;
    /** The branch the request named. A created repository's own default branch wins. */
    defaultBranch: string;
    /** The repository created upstream; null for a project with no repository (Config Volume Plan P7.4). */
    provisioned: ProvisionedRepo | null;
    authMethod: 'github_app' | 'managed' | 'oauth' | null;
    initialSeedState: ManagedRepoSeedState;
    now: Date;
  },
): Promise<{ result: ProvisionResult } | { row: ProjectRow }> {
  const values: ProjectRowInsert = {
    projectId,
    accountId: scope.accountId,
    name,
    // Recorded so a LATER retry short-circuits above, and so the partial
    // unique index makes "one key, one project" true even when two calls
    // race past the pre-check. Null when the caller sent no key.
    idempotencyKey,
    // No repository: an empty URL (the column is NOT NULL), what every reader
    // of a project without one expects.
    repoUrl: provisioned?.upstreamUrl ?? '',
    defaultBranch: provisioned?.defaultBranch ?? defaultBranch,
    // The starter this route seeds (buildProjectSeedFiles, below) ships
    // kortix.yaml — record that as the canonical path. A CLI `kortix ship`
    // that pushes its own files instead of seeding still scaffolded via
    // `kortix init` (same @kortix/starter, same kortix.yaml), so this holds
    // for both the web and CLI creation paths.
    manifestPath: 'kortix.yaml',
    status: 'active',
    metadata: {
      // No repository: only the seed state, which the replay window reads.
      git: !provisioned ? { seed: initialSeedState } : {
        url: provisioned.upstreamUrl,
        upstream_url: provisioned.upstreamUrl,
        default_branch: provisioned.defaultBranch,
        provider,
        managed: !ownGit,
        ...ownGit?.metadata,
        auth: {
          method: authMethod,
          ref: provisioned.credentialRef,
          installation_id: provisioned.installationId,
        },
        repo_id: provisioned.externalRepoId,
        owner: provisioned.repoOwner,
        name: provisioned.repoName,
        // Scaffold-seed intent + outcome. Without this, an empty managed repo
        // is indistinguishable from a seeded one and nothing can repair it —
        // the defect behind "brand-new project has no files, no agents, no
        // skills, and session start 500s on refs/heads/main".
        seed: initialSeedState,
      },
      // No repository: served from its config volume whatever the deployment
      // default becomes later, because it has no other config.
      ...(!provisioned ? { experimental: { config_volume: true } } : {}),
      // MANDATORY DECLARED AGENTS (Phase 2): every project created through this
      // route is "new" in the spec's sense — subject to declared-agent
      // enforcement from birth, regardless of the platform-wide
      // KORTIX_REQUIRE_DECLARED_AGENTS flag (see projectRequiresDeclaredAgents /
      // createProjectSession). Pre-existing projects (this flag absent/false)
      // keep the v1 adopt-to-govern behavior untouched.
      require_declared_agents: true,
      ...(iconGlyph ? { icon_glyph: iconGlyph } : icon ? { icon } : {}),
      ...(region ? { [WORKSPACE_REGION_METADATA_KEY]: region } : {}),
    },
    updatedAt: now,
  };

  let row: ProjectRow;
  emit('registering');
  try {
    row = await insertProjectRow(values);
  } catch (error) {
    // Two unique indexes can refuse this INSERT:
    //   - `uq_projects_workspace_account`: the account gained its one active
    //     project between the pre-check and here (Workspaces 1:1);
    //   - `idx_projects_account_idempotency_key`: two provisions carrying one
    //     key raced past the pre-check, and this one lost.
    // Either way this request's upstream repo belongs to nothing and must not
    // be left behind. When both apply, Postgres names whichever index it
    // checked first, so a workspace conflict whose key has a winner is the key
    // race: the caller retried one create, and gets the winner's project.
    const workspaceConflict = isWorkspaceOnePerAccountConflict(error);
    if (!workspaceConflict && !isProvisionIdempotencyConflict(error)) throw error;
    const winner = await findIdempotentProvision(
      lookupProvisionByIdempotencyKey,
      scope.accountId,
      idempotencyKey,
    );
    if (workspaceConflict && !winner) {
      if (provisioned) {
        await deleteMintedRepo(
          backend,
          provider,
          provisioned,
          `account=${scope.accountId} repo=${provisioned.repoName ?? provisioned.upstreamUrl} ` +
            `owner=${provisioned.repoOwner ?? 'unknown'} repo_id=${provisioned.externalRepoId ?? 'unknown'}`,
          'workspace_has_project',
        );
      }
      const occupied = await workspaceHasProjectDenial(scope.accountId);
      return { result: { status: 409, body: occupied ?? workspaceHasProjectBody(scope.accountId, null) } };
    }
    if (provisioned) {
      const mintedRepo = provisioned.repoName ?? provisioned.upstreamUrl;
      const orphanContext =
        `account=${scope.accountId} key=${idempotencyKey} ` +
        `winner=${winner?.projectId ?? 'unresolved'} repo=${mintedRepo} ` +
        `owner=${provisioned.repoOwner ?? 'unknown'} repo_id=${provisioned.externalRepoId ?? 'unknown'}`;
      console.warn(
        `[projects] provision lost an idempotency-key race ${orphanContext} — deleting the repo ` +
          `this request minted`,
      );
      await deleteMintedRepo(backend, provider, provisioned, orphanContext, 'idempotency_race');
    }
    // ONE RULE, BOTH CALL SITES — the winner goes through the SAME classifier
    // the pre-check uses. This path is MORE exposed to the in-flight problem,
    // not less: we re-read the winner milliseconds after its own INSERT, while
    // its seed push is still running, so a pending seed here is the normal case
    // rather than a narrow overlap. Replaying it would hand back a project_id
    // the winner's own rollback may delete.
    //
    // `classifyProvisionReplay(null, …)` is `create`, so this single branch
    // also covers a winner we cannot re-read — which is a 409 for the same
    // reason, never a 500 with an orphan: the constraint proved a project with
    // this key exists, so retrying is right.
    // A missing race winner must not continue creation, unlike a preflight miss.
    return { result: (await replayAnswer(winner, scope.userId)) ?? inFlightAnswer() };
  }
  return { row };
}

/** Push and verify the scaffold seed. A failed seed rolls back the repo and the project row. */
async function seedProvisionedRepo(
  emit: ProvisionEmit,
  { backend, name, starterTemplate, ownGit }: ProvisionRequest,
  scope: ProvisionContext['scope'],
  {
    seedStarter,
    repoSlug,
    now,
    row,
    provisioned,
    connRef,
    writeUpstream,
    internalPushToken,
  }: {
    seedStarter: boolean;
    repoSlug: string;
    now: Date;
    row: ProjectRow;
    provisioned: ProvisionedRepo;
    connRef: GitConnectionRef;
    writeUpstream: UpstreamGit | null;
    internalPushToken: string | null;
  },
): Promise<{ result: ProvisionResult } | { seeded: boolean }> {
  // If seeding fails we roll back the orphan repo + project so we never leave a
  // half-created project behind — and, since #5871, "fails" includes "the
  // backend accepted the push but the default branch is not there". A project
  // whose repo has no default branch is structurally unusable (no files, no
  // agents, no skills, manifest detection falls back to v1, session start dies
  // on `couldn't find remote ref refs/heads/main`), so it must never be
  // reported as `status: active`.
  let seeded = false;
  emit('seeding');
  if (seedStarter) {
    try {
      if (!internalPushToken) throw new Error('no push credential resolved for seeding');
      const seed = await buildProjectSeedFiles({
        projectName: name,
        repoFullName: repoSlug,
        template: starterTemplate,
      });
      // Seed a deterministic scaffold root followed by the project's small
      // customization commit. Fresh-session boot can import that exact second
      // commit from the API mirror as a bounded Git bundle, on top of the
      // image-baked root, without an in-sandbox network fetch.
      const push = () => pushSeedFiles({
        backend, connRef, token: internalPushToken,
        branch: provisioned.defaultBranch, files: seed.files, baseFiles: seed.baseFiles,
      });
      // Own-host create-only pushes must fail closed. An unrelated branch appearing
      // after inspection is not evidence that our seed succeeded.
      if (ownGit) await push();
      else await pushVerifiedSeed({
        projectId: row.projectId,
        branch: provisioned.defaultBranch,
        push,
        remoteHasBranch: () =>
          remoteBranchExists(
            {
              projectId: row.projectId,
              repoUrl: writeUpstream?.url ?? connRef.upstreamUrl,
              defaultBranch: provisioned.defaultBranch,
              manifestPath: row.manifestPath,
              gitAuthToken: internalPushToken,
              gitAuthHeaders: writeUpstream?.headers ?? {},
            },
            provisioned.defaultBranch,
          ),
      });
      seeded = true;
      // The seed is the base branch's first commit: publish its config release
      // before the first session asks (config-releases/publish.ts).
      void import('./lib/config-convergence-triggers')
        .then((triggers) => triggers.notifyBaseBranchMoved(row.projectId, provisioned.defaultBranch, 'seed'))
        .catch(() => {});

      // Mirror the seeded manifest's declared default agent into
      // project.metadata (see defaultAgentFromSeedFiles in ../seed-files.ts)
      // so session creation resolves it from birth instead of falling back
      // to the non-binding 'default' sentinel — see
      // llm-gateway/resolution/default-model.ts's agentNameOfSession for the
      // defense-in-depth fallback that also covers pre-existing/CLI-created
      // projects where this mirror is still stale.
      const seededDefaultAgent = defaultAgentFromSeedFiles(seed.files, row.manifestPath);
      const verifiedSeedState = buildManagedRepoSeedState({
        seeded: true,
        expected: true,
        reason: 'seeded',
        at: new Date().toISOString(),
        template: starterTemplate,
      });
      row.metadata = {
        ...((row.metadata as Record<string, unknown> | null) ?? {}),
        ...(seededDefaultAgent ? { default_agent: seededDefaultAgent } : {}),
        git: {
          ...(((row.metadata as { git?: Record<string, unknown> } | null)?.git) ?? {}),
          seed: verifiedSeedState,
        },
      };
      // Persist ONLY the keys this step owns: `git` merges NESTED, in-SQL — a
      // shallow top-level patch of the whole `git` object wiped `managed`,
      // `url` and `auth` from the row the insert wrote microseconds earlier, so
      // every seeded workspace served `metadata.git` without `managed` and the
      // CLI read the managed repo as unmanaged. The composed write lives in
      // `metadataMergeGitSeed` (workspaces/rows.ts) so the regression test
      // exercises the same expression. `row.metadata` above stays the
      // in-memory copy the creation response serializes.
      if (!ownGit) await updateProjectRows(eq(projectsView.projectId, row.projectId), {
        metadata: metadataMergeGitSeed(
          verifiedSeedState,
          seededDefaultAgent ? { default_agent: seededDefaultAgent } : {},
        ),
        updatedAt: new Date(),
      }).catch(() => {}); // best-effort — a mirror-write hiccup must not fail project creation

    } catch (error) {
      const stage = error instanceof ManagedRepoSeedError ? error.stage : 'push';
      console.error(
        `[projects] provision rolled back project=${row.projectId} account=${scope.accountId} ` +
          `repo=${connRef.repoName ?? connRef.upstreamUrl} stage=${stage}:`,
        error instanceof Error ? error.message : error,
      );
      const rollbackContext =
        `project=${row.projectId} account=${scope.accountId} repo=${connRef.repoName ?? connRef.upstreamUrl}`;
      try {
        await backend.deleteRepo(connRef);
      } catch (deleteError) {
        appLogger.error(
          `[projects] ORPHANED MANAGED REPO — provision failed to delete the repo it minted ` +
            `${rollbackContext} stage=seed_rollback`,
          { error: deleteError instanceof Error ? deleteError.message : String(deleteError) },
        );
      }
      // A surviving row points at a deleted repo, and a retry with the same
      // idempotency key would replay it as a success.
      await deleteProjectRows(eq(projectsView.projectId, row.projectId)).catch((deleteError) => {
        appLogger.error(
          `[projects] provision rollback left the project row ${rollbackContext}:`,
          { error: deleteError instanceof Error ? deleteError.message : String(deleteError) },
        );
      });
      return {
        result: {
          status: 502,
          body: {
            error: (error as Error).message || 'Failed to seed project repo',
            code: stage === 'verify' ? 'seed_verification_failed' : 'seed_push_failed',
          },
        },
      };
    }
  } else if (!ownGit) {
    // Legal, but never silent: the caller owns this repo's first commit. Log it
    // so an empty managed repo in production is always attributable.
    console.warn(
      `[projects] provisioned managed repo WITHOUT a scaffold seed project=${row.projectId} account=${scope.accountId} repo=${connRef.repoName ?? connRef.upstreamUrl} — the caller must push the first commit (kortix ship); the project has no default branch yet`,
    );
  }
  return { seeded };
}
