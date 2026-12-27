import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { type SQL, and, eq, sql } from 'drizzle-orm';
import { queueProjectFolderRecheck } from '../../drives/service';
/** One project: read, detail, and update. */
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json, lenientBody } from '../../openapi';
import { db } from '../../shared/db';
import { readJsonObject } from '../../shared/http-body';
import { validateRef } from '../../shared/git-ref';
import { uuidsIn } from '../../shared/validate';
import { allowStaleMirrorReads } from '../git/mirror';
import { getProjectGitConnection } from '../lib/git';
import {
  agentSessionWorkspaceAllowsRepository,
  assertAgentSessionWorkspaceAllowsRepository,
  assertProjectCapability,
  loadProjectForUser,
} from '../lib/access';
import { CONFIG_VOLUME_ROUTE, sessionReadsConfigOnly } from '../lib/http-project-access';
import { loadProjectDetailConfig } from '../lib/project-detail-config';
import { ProjectSchema, projectsApp } from '../lib/app';
import { normalizeString, serializeProject, serializeProjectGitConnection } from '../lib/serializers';
import { manifestPathInput, manifestPathOutsideTopRefusal } from '../lib/manifest-path-input';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { MANIFEST_WRITE_ACTIONS } from '../change-request-policy';
import { MANIFEST_PROJECT_NAME_KEY, commitProjectName } from '../lib/manifest-project-name';
import { renameAccountOfSoleProject } from '../lib/workspace-name';
import { normalizeProjectIcon } from '../lib/project-icon';
import { normalizeProjectGlyph } from '../lib/project-glyph';
import { workspaceIdParam } from '../../shared/route-params';
import { assertNoGrantEscalation } from '../../middleware/agent-grant-ceiling';
import { requestConfigWriter } from '../../middleware/config-writer';
import { servedManifestGrants } from '../agents/grants';
import { servedRootTip } from '../config-source/served-root-tip';
import { heldBodyOf } from '../lib/config-save';
import { HELD_CHANGE_RESPONSE } from '../lib/held-change-response';
import type { AppEnv } from '../../types';
import { metadataMerge, projectsView, updateProjectRows, updateProjectRowsReturning, type ProjectRowInsert, type ProjectRowSet } from '../../workspaces/rows';

/** `GET /:projectId/detail`: the project plus its git connection and the
 *  manifest summary the settings pages read. */
const ProjectDetailSchema = z
  .object({
    project: ProjectSchema,
    git_connection: z.record(z.string(), z.unknown()).nullable(),
    config: z.record(z.string(), z.unknown()),
    file_count: z.number().openapi({
      deprecated: true,
      description: 'Deprecated: use `GET /projects/{projectId}/files`.',
    }),
    files: z.array(z.record(z.string(), z.unknown())).openapi({
      deprecated: true,
      description: 'Deprecated: the first 300 repository paths only. Use `GET /projects/{projectId}/files?path=<folder>`.',
    }),
  })
  .openapi('ProjectDetail');

/**
 * One project record as the caller may see it: `null` when the project does
 * not exist or the caller may not read it. A session without repository
 * access gets the record minus every repository field (its CLI needs the
 * flags). Stamps `last_opened_at` behind the answer. `GET /v1/projects/:id`
 * and `GET /v1/workspaces/:id` both read through here.
 */
export async function readProjectRecord(c: Context<AppEnv>, projectId: string) {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return null;
  const repositoryVisible = await agentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId, loaded.row);

  // The open stamp is a page-view counter: the project selector and the
  // command palette sort by it, and nothing in this request reads it back.
  // Awaiting it put a row-lock write on the hottest read route; under DB
  // contention (prod 2026-09-29, KRTX-470) that commit wait landed on every
  // page view's latency. The response now answers first and the write lands
  // behind it — the same rule the audit-pool learning fixed for
  // POST /internal/gateway/trace (KRTX-609).
  void updateProjectRows(eq(projectsView.projectId, projectId), { lastOpenedAt: new Date(), updatedAt: new Date() })
    .catch((error: unknown) => {
      console.warn('[projects] last-opened stamp failed', {
        projectId,
        reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
      });
    });

  const project = serializeProject(loaded.row, {
    projectRole: loaded.projectRole,
    effectiveRole: loaded.effectiveRole,
  });
  return { loaded, project: repositoryVisible ? project : withoutRepositoryFields(project) };
}

/** A serialized project without its repository fields: what a session without repository access reads. */
function withoutRepositoryFields<P extends object>(project: P): P {
  return { ...project, repo_url: '', git_origin_url: '', default_branch: '', manifest_path: '' };
}

/** A ref made only of hex characters: git reads it as a commit id when no branch has that name. */
const COMMIT_ID_SHAPE = /^[0-9a-f]{4,64}$/i;
const DEFAULT_BRANCH_REFUSAL =
  'default_branch must name a branch by its name: a session branch, a commit id, HEAD or a full ref name (refs/, heads/, tags/, remotes/) cannot be the default branch.';
/**
 * A name git reads as another ref (`rev-parse` tries `refs/<name>`, `refs/tags/<name>`, `refs/remotes/<name>/HEAD`):
 * `refs/heads/main` or `heads/main` names `main` again, `HEAD` and `<remote>/HEAD` a symbolic ref, `tags/`, `remotes/` no
 * branch. A save on the plain name would not match it, and would skip the checks a default branch takes.
 */
const REF_ALIAS_SHAPE = /^(refs|heads|tags|remotes)\/|(^|\/)HEAD$/;

/** `projects.secret_default_strategy`: how a secret with no strategy of its own is delivered. */
const SECRET_STRATEGIES = ['runtime', 'egress', 'broker', 'denied'] as const satisfies readonly NonNullable<
  ProjectRowInsert['secretDefaultStrategy']
>[];

export function registerProjectDetailRoutes(): void {
  // GET /v1/projects/:projectId

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}',
      operationId: 'projects.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Get a project',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
      },
      responses: {
        200: json(ProjectSchema, 'The project'),
        ...errors(404),
      },
    }),
    async (c) => {
      const requestedProjectId = workspaceIdParam(c);
      const projectId = requestedProjectId === 'current'
        ? c.get('tokenProjectId')
        : requestedProjectId;
      if (!projectId) return c.json({ error: 'Not found' }, 404);
      const record = await readProjectRecord(c, projectId);
      if (!record) return c.json({ error: 'Not found' }, 404);
      return c.json(record.project);
    },
  );

  // GET /v1/projects/:projectId/detail

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/detail',
      operationId: 'workspaces.detail.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Get project detail with configuration',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
      },
      responses: {
        200: json(ProjectDetailSchema, 'Project detail'),
        ...errors(404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // In view mode the detail is the config volume head's (M1 is git only): a session gets the shell, the agents and
      // skills at its level, and no file list, raw manifest or repository field (`sessionReadsConfigOnly`). Outside it a
      // session without repository access is refused, as before.
      await assertAgentSessionWorkspaceAllowsRepository(c, loaded.row.accountId, projectId, loaded.row, CONFIG_VOLUME_ROUTE);
      const configOnly = sessionReadsConfigOnly(c);
      // A page view: serve the warm git mirror, refresh it behind the response.
      allowStaleMirrorReads();

      // The config+files half: ../lib/project-detail-config.ts.
      const { config, files, file_count, headers } = await loadProjectDetailConfig(c, loaded, loaded.row.defaultBranch);
      for (const [name, value] of Object.entries(headers)) c.header(name, value);
      // The parsed kortix.yaml stays on the server: no client reads it, and on
      // a large project it was 84 KB of a 208 KB body that every project page
      // loads (2026-11-04). The summary below, and `manifest_raw` for the
      // agent editor, are what the readers use.
      const { manifest: _parsedManifest, ...wireConfig } = config;
      const project = serializeProject(loaded.row, {
        projectRole: loaded.projectRole,
        effectiveRole: loaded.effectiveRole,
      });
      return c.json({
        // The record a session without repository access reads (`readProjectRecord`): no repository field.
        project: configOnly ? withoutRepositoryFields(project) : project,
        git_connection: configOnly ? null : serializeProjectGitConnection(await getProjectGitConnection(projectId)),
        config: wireConfig,
        file_count,
        files,
      });
    },
  );

  // PATCH /v1/projects/:projectId

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}',
      operationId: 'projects.update',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Update project name or settings',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            name: z.string().optional().openapi({ description: 'New project name.' }),
            default_branch: z.string().optional().openapi({ description: 'New default branch: a branch name. A session branch, a commit id, HEAD or a full ref name (refs/, heads/, tags/, remotes/) answers 400 DEFAULT_BRANCH_INVALID. A manifest there that gives an agent a Kortix permission the caller does not hold answers 403 grant_exceeds_own_access; a branch that moves during the switch answers 409 served_root_moved.' }),
            manifest_path: z.string().optional().openapi({ description: 'New manifest path. A path that starts with "/", holds "\\", a control character or "..", ends with "/", has an empty or "." segment, or is inside a config folder (agents/, skills/, …) answers 400 manifest_path_invalid. With path_access on, a path in any folder (one with "/") answers the same 400: the root manifest stays at the top of the repository, where Files shows it at /Config/<file>. Changing it needs every manifest write permission: the first one missing answers 403 with that action.' }),
            icon: z.string().optional().openapi({ description: 'Project icon name. null clears it.' }),
            icon_glyph: z.string().optional().openapi({ description: 'Project icon glyph. null clears it.' }),
            secret_default_strategy: z.enum(SECRET_STRATEGIES).optional().openapi({ description: 'How a secret with no strategy of its own is delivered to sessions.' }),
          }) } } },
      },
      responses: {
        200: json(ProjectSchema, 'The updated project'),
        // A rename on a workspace served from its config volume, by an agent whose change waits for a person.
        ...HELD_CHANGE_RESPONSE,
        ...errors(400, 403, 404, 409, 422, 502, 503),
      },
    }),
    // biome-ignore lint/suspicious/noExplicitAny: the shared handler answers a plain Response.
    async (c) => patchProjectRecord(c) as any,
  );
}

/**
 * `PATCH /v1/projects/:id`, and `PATCH /v1/workspaces/:id` once the canonical
 * route has refused the workspace settings keys: name, icon, default branch,
 * manifest path and the secret delivery default.
 */
export async function patchProjectRecord(c: Context<AppEnv>): Promise<Response> {
  const projectId = workspaceIdParam(c);
  const body = await readJsonObject(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return c.json({ error: 'Not found' }, 404);
  // Editing project config (name / default_branch / manifest_path) is a
  // customize-write capability. manifest_path is especially sensitive: it
  // selects which kortix.yaml drives per-agent env scoping, so a custom role
  // can withhold it and a scoped agent must hold it (central fold).
  await assertProjectCapability(
    c,
    loaded.userId,
    loaded.row.accountId,
    projectId,
    PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
  );

  const updates: ProjectRowSet = { updatedAt: new Date() };
  const name = normalizeString(body.name);
  const defaultBranch = normalizeString(body.default_branch ?? body.defaultBranch);
  // Checked before any write: the rename below commits to the config first.
  const manifest = manifestPathInput(body);
  if ('error' in manifest) return c.json(manifest, 400);
  // A new path makes another file the root: a manifest no review saw. So a
  // change asks every manifest write permission, in the list's order, as a
  // session's push to the default branch does (git-proxy/ref-policy.ts). The
  // stored path sent again asks nothing more.
  if (manifest.path && manifest.path !== loaded.row.manifestPath) {
    const outsideTop = manifestPathOutsideTopRefusal(manifest.path, resolveFeatureFlag(loaded.row.metadata, 'path_access'));
    if (outsideTop) return c.json(outsideTop, 400);
    for (const action of MANIFEST_WRITE_ACTIONS) await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
  }

  if (name) updates.name = name;
  if (defaultBranch) {
    updates.defaultBranch = validateRef(defaultBranch);
    // Every member reads the default branch: the project page, every read without a ref, the base of a new
    // session. So it is never a session branch (a name with a UUID in it), even one the caller may open, and
    // never a commit id (only hex characters, as `validateSha` takes). The rule needs no session lookup, so the
    // answer does not tell whether a UUID is a session.
    if (uuidsIn(updates.defaultBranch).length > 0 || COMMIT_ID_SHAPE.test(updates.defaultBranch) || REF_ALIAS_SHAPE.test(updates.defaultBranch)) {
      return c.json({ error: DEFAULT_BRANCH_REFUSAL, code: 'DEFAULT_BRANCH_INVALID' }, 400);
    }
  }
  if (manifest.path) updates.manifestPath = manifest.path;
  // Another default branch or root path makes another manifest the one every
  // session runs, and no save of it was compared: the grant ceiling of a
  // manifest save compares it with the one served now, so the writer gives
  // no agent more than it holds.
  // The new branch's tip is read before the comparison and again after the
  // update (`servedRootTip`): a commit in between puts the old root back.
  const nextBranch = defaultBranch ? validateRef(defaultBranch) : loaded.row.defaultBranch;
  const nextPath = manifest.path ?? loaded.row.manifestPath;
  const rootSwitch = nextBranch !== loaded.row.defaultBranch || nextPath !== loaded.row.manifestPath;
  const checkedTip = rootSwitch ? await servedRootTip(loaded.row, nextBranch) : null;
  if (rootSwitch) {
    const [before, after] = await Promise.all([
      servedManifestGrants(loaded.row),
      servedManifestGrants({ ...loaded.row, defaultBranch: nextBranch, manifestPath: nextPath }),
    ]);
    await assertNoGrantEscalation(c, loaded.actor, projectId, before, after);
  }
  if ('secret_default_strategy' in body) {
    const strategy = body.secret_default_strategy;
    if (typeof strategy !== 'string' || !(SECRET_STRATEGIES as readonly string[]).includes(strategy)) {
      return c.json({ error: `secret_default_strategy must be one of ${SECRET_STRATEGIES.join(', ')}` }, 400);
    }
    // The default decides how every unconfigured secret reaches a session:
    // the secret-write capability, on top of the settings write above.
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE);
    updates.secretDefaultStrategy = strategy as (typeof SECRET_STRATEGIES)[number];
  }

  // `icon` and `icon_glyph` are the two fields here where "absent" and "null"
  // mean different things, and where a malformed value must be distinguished
  // from an explicit removal. Both normalizers collapse invalid input AND an
  // explicit null to `null`, so only the request BODY — not the normalizer's
  // return value — can tell those apart. Resolution is by VALIDITY, not by
  // key presence, so a PATCH agrees with the three create paths (provision /
  // create-repo / link-repository) on every shared input, including a body
  // that carries both keys:
  //
  //   neither key present                 → no metadata write; untouched
  //   icon_glyph valid                    → merge { icon_glyph }, delete `icon`
  //   icon_glyph invalid, icon valid      → merge { icon },       delete `icon_glyph`
  //   icon valid alone                    → merge { icon },       delete `icon_glyph`
  //   icon_glyph invalid, icon invalid/absent, icon_glyph: null   → delete `icon_glyph`
  //   icon invalid/absent, icon_glyph invalid/absent, icon: null  → delete `icon`
  //   icon: null AND icon_glyph: null (both explicit)             → delete BOTH keys
  //   icon invalid alone (no valid glyph, no explicit null)       → no metadata write
  //   both invalid, neither explicitly null                       → no metadata write
  //
  // A malformed value must never be able to wipe a choice the user made — only
  // an explicit `null` on a key clears THAT key. Sending both keys `null` in
  // the same request reads as "clear the icon entirely" and clears both,
  // rather than picking one key to privilege for deletion.
  //
  // THE INVARIANT: a project shows one icon, so writing either key deletes the
  // other in the SAME statement — `metadataMerge` emits
  // `(coalesce(metadata,'{}') - 'icon') || '{"icon_glyph":…}'::jsonb`, one
  // expression under the row's own lock. Enforcing it here rather than in the
  // modal means every client gets the rule without implementing it.
  //
  // A valid `icon_glyph` always wins over `icon` (checked first below), same
  // as the create paths: a request carrying both valid values resolves to the
  // glyph, and the emoji is dropped.
  const iconGlyphPresent = 'icon_glyph' in body;
  const iconGlyph = iconGlyphPresent ? normalizeProjectGlyph(body.icon_glyph) : null;
  const iconPresent = 'icon' in body;
  const icon = iconPresent ? normalizeProjectIcon(body.icon) : null;

  let metadataExpr: SQL | undefined;
  if (iconGlyph) {
    metadataExpr = metadataMerge({ icon_glyph: iconGlyph }, ['icon']);
  } else if (icon) {
    metadataExpr = metadataMerge({ icon }, ['icon_glyph']);
  } else {
    // Neither side resolved to a value worth storing. Delete only the keys
    // the caller EXPLICITLY nulled — a key that's absent or merely malformed
    // is left untouched, per the invariant above.
    const deleteKeys: string[] = [];
    if (iconGlyphPresent && body.icon_glyph === null) deleteKeys.push('icon_glyph');
    if (iconPresent && body.icon === null) deleteKeys.push('icon');
    if (deleteKeys.length > 0) metadataExpr = metadataMerge({}, deleteKeys);
  }

  // kortix.yaml owns project.name: commit the rename first; a refused commit renames nothing.
  if (name && name !== loaded.row.name) {
    const declared = await commitProjectName(loaded.row, name, requestConfigWriter(c, loaded.row.accountId));
    if (!declared.ok) {
      // An agent's rename waits for a person (202): nothing in this request is written.
      const held = heldBodyOf(declared);
      if (held) return c.json(held, 202);
      return c.json({ ...declared.body, error: declared.error, code: declared.code ?? 'manifest_write_failed' }, declared.status as 400 | 404 | 409 | 422 | 502 | 503);
    }
    metadataExpr = metadataExpr
      ? sql`${metadataExpr} || ${JSON.stringify({ [MANIFEST_PROJECT_NAME_KEY]: name })}::jsonb`
      : metadataMerge({ [MANIFEST_PROJECT_NAME_KEY]: name });
  }

  if (metadataExpr) updates.metadata = metadataExpr;
  const [row] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), updates);

  if (!row || row.status === 'archived') return c.json({ error: 'Not found' }, 404);
  if (rootSwitch && (await servedRootTip(row, nextBranch)) !== checkedTip) {
    // The branch moved after the comparison: its new tip was never compared. Put the old root back, if this write is still the row's.
    await updateProjectRows(
      and(eq(projectsView.projectId, projectId), eq(projectsView.defaultBranch, nextBranch), eq(projectsView.manifestPath, nextPath))!,
      { defaultBranch: loaded.row.defaultBranch, manifestPath: loaded.row.manifestPath, updatedAt: new Date() },
    );
    return c.json({ error: `Branch ${nextBranch} moved while the workspace switched to it. The default branch and manifest path did not change: try again.`, code: 'served_root_moved' }, 409);
  }
  // The default branch decides whether a session's change lands without a
  // person, so it is an input of the level at which the session's box mounts
  // the project folder `/Project` (drives/project-folder.ts). Every box that
  // holds it writable is queued for the drive worker before this answers.
  if (updates.defaultBranch && updates.defaultBranch !== loaded.row.defaultBranch) await queueProjectFolderRecheck(projectId);
  // Workspace name = account name = project name: the account's only
  // project renames the account with it.
  if (name && name !== loaded.row.name) await renameAccountOfSoleProject(row, name);
  return c.json(
    serializeProject(row, {
      projectRole: loaded.projectRole,
      effectiveRole: loaded.effectiveRole,
    }),
  );
}
