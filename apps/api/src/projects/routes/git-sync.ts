/**
 * GitHub sync of a workspace served from its config volume: its repository's
 * default branch, its config and its `/Project` folder stay in step.
 *
 * - `GET /{workspaceId}/git/sync`: what the sync did last (`project.gitops.read`).
 * - `PUT /{workspaceId}/git/sync`: on or off, an account owner's or admin's
 *   setting ({@link forSyncSetting}, people only).
 * - `POST /{workspaceId}/git/sync/run`: sync now (`project.gitops.push`).
 * - `POST /{workspaceId}/git/sync/deletes/confirm`: let a large delete through
 *   (the same people).
 *
 * The service is `repo-sync/settings.ts`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { GitSyncDeletesConfirmSchema, GitSyncRunResultSchema, GitSyncSettingsSchema, GitSyncStateSchema } from '@kortix/api-contract';
import type { Context } from 'hono';
import { ACCOUNT_ACTIONS, actorOf, assertAuthorized, authorize, PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { auth, errors, json } from '../../openapi';
import { recordAuditEvent } from '../../shared/audit';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { configVolumeOff } from '../config-versions/service';
import { projectsApp } from '../lib/app';
import { servedConfigVolume } from '../lib/config-volume-files';
import { assertProjectCapability, loadProjectForUser, projectCapabilityAllowed } from '../lib/http-project-access';
import { confirmSyncDeletes, readGitSyncState, requestGitSyncRun, setGitSync } from '../repo-sync/settings';

const Params = z.object({ workspaceId: z.string() });

const refused = (code: string, error: string) => ({ status: 'refused', http_status: 409, code, error }) as const;

const OFF = refused('git_sync_off', 'GitHub sync is off for this workspace: a workspace owner or admin turns it on (PUT git/sync with enabled true).');
const NO_REPOSITORY = refused('git_sync_no_repository', 'This workspace has no repository to sync with: connect one first (Settings, Git repo).');
const DELETES_CHANGED = refused('git_sync_deletes_changed', 'No delete with this digest waits: read the sync again and confirm the one it names now.');

const COMMON =
  'For a workspace served from its config volume; any other answers 409 `config_volume_off` (`status: "refused"`, `http_status`, `code`, `error`). ' +
  'A workspace the caller cannot read, or that does not exist, answers 404 `{error: "Not found"}`. ';

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The project after the route's right `action`, when it is served from its config volume; else the answer. */
async function forSync(c: Context<AppEnv>, action: string): Promise<{ projectId: string; loaded: Loaded } | { response: Response }> {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) };
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
  if (!(await servedConfigVolume(loaded.row))) {
    const off = configVolumeOff();
    return { response: c.json(off.body, off.status) };
  }
  return { projectId, loaded };
}

/**
 * {@link forSync} for the setting itself. It opens the config to everyone who
 * can push, people with no access in Kortix included, so a workspace manager
 * (`project.settings.write`) does not decide it alone: the person must also
 * administer the account.
 */
async function forSyncSetting(c: Context<AppEnv>) {
  const ready = await forSync(c, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE);
  if ('loaded' in ready) await assertAuthorized(await actorOf(c, ready.loaded.row.accountId), ACCOUNT_ACTIONS.ACCOUNT_WRITE);
  return ready;
}

/** Whether the caller passes {@link forSyncSetting}. */
async function maySetSync(c: Context<AppEnv>, { row, userId }: Loaded): Promise<boolean> {
  if (isProjectSessionPrincipal(c) || !(await projectCapabilityAllowed(c, userId, row.accountId, row.projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE))) return false;
  return (await authorize(await actorOf(c, row.accountId), ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed;
}

const audit = (loaded: Loaded, action: string, after: Record<string, unknown>) =>
  recordAuditEvent({ accountId: loaded.row.accountId, actorUserId: loaded.userId, action, resourceType: 'project', resourceId: loaded.row.projectId, after });

export function registerGitSyncRoutes(): void {
  registerReadAndRun();
  registerSettings();
}

function registerReadAndRun(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/git/sync',
      operationId: 'git.sync.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_READ,
      'x-kortix-exposure': 'agent',
      tags: ['git'],
      summary: 'Read GitHub sync',
      description:
        "While on, a push to the repository's default branch updates the workspace (config files as a config version, every other file in `/Project`; with `config_one_tree` on, every file but memory/ as a config version, and memory/ in `/Memory`), and a change in Kortix becomes a commit on that branch. " +
        '`status` is what the sync does now; `problem` why a part waits; `conflicts` the files both sides changed, with where the other copy is; `left_out` the files it leaves where they are. ' +
        'Only a caller who may manage the sync (`can_manage`) gets paths. ' +
        COMMON,
      ...auth,
      request: { params: Params },
      responses: { 200: json(GitSyncStateSchema, 'The sync'), ...errors(401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forSync(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      if ('response' in ready) return ready.response as never;
      return c.json(await readGitSyncState(ready.loaded.row, await maySetSync(c, ready.loaded)), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/git/sync/run',
      operationId: 'git.sync.run',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['git'],
      summary: 'Run GitHub sync now',
      description:
        '202 `status: "due"`: the sync compares both sides at its next tick (every 20 s), also one that waits for a person or a retry. 409 `git_sync_off` while the sync is off. ' + COMMON,
      ...auth,
      request: { params: Params },
      responses: { 202: json(GitSyncRunResultSchema, 'The sync runs at its next tick'), ...errors(401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forSync(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      if ('response' in ready) return ready.response as never;
      if (!(await requestGitSyncRun(ready.projectId))) return c.json(OFF, 409) as never;
      return c.json({ status: 'due' as const }, 202);
    },
  );
}

function registerSettings(): void {
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/git/sync',
      operationId: 'git.sync.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['git'],
      summary: 'Turn GitHub sync on or off',
      description:
        '`enabled: true` keeps the default branch, the config and `/Project` in step, both ways. For an owner or admin of the account. While it is on, anyone who can push to the repository can change agents, prompts and permissions in this workspace, without access in Kortix, and anyone who can edit `/Project` (with `config_one_tree` on: any file of the config volume, or `/Memory`) changes the default branch. ' +
        'A push never gives an agent rights over who has access (members, roles, rules, credentials), and never sends a connector\'s stored credential to another address: `problem.code` `access_change` then asks to make that change in Kortix. ' +
        '`enabled: false` stops it: both sides keep what they have, and turning it on again goes on from the last common state. ' +
        'When both sides changed the same lines of a file, the newer change wins and the other copy stays in history. ' +
        'Answers the sync as `GET` does; 409 `git_sync_no_repository` when the workspace has no repository. ' +
        COMMON,
      ...auth,
      request: { params: Params, body: { required: true, content: { 'application/json': { schema: GitSyncSettingsSchema } } } },
      responses: { 200: json(GitSyncStateSchema, 'The sync'), ...errors(400, 401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forSyncSetting(c);
      if ('response' in ready) return ready.response as never;
      const { row, userId } = ready.loaded;
      const { enabled } = c.req.valid('json');
      const changed = await setGitSync(row, enabled, userId);
      if (changed === 'no_repository') return c.json(NO_REPOSITORY, 409) as never;
      if (changed) await audit(ready.loaded, enabled ? 'project.git_sync.enable' : 'project.git_sync.disable', { enabled });
      return c.json(await readGitSyncState(row, true), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/git/sync/deletes/confirm',
      operationId: 'git.sync.deletes.confirm',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['git'],
      summary: 'Confirm a large delete in GitHub sync',
      description:
        'A delete of at least 10 files and 30 % of a side waits (`deletes`). `digest` names the delete the caller saw: the sync deletes those files on the other side at its next tick. For an owner or admin of the account. 409 `git_sync_deletes_changed` when another delete waits now, or none. ' +
        COMMON,
      ...auth,
      request: { params: Params, body: { required: true, content: { 'application/json': { schema: GitSyncDeletesConfirmSchema } } } },
      responses: { 200: json(GitSyncStateSchema, 'The sync'), ...errors(400, 401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forSyncSetting(c);
      if ('response' in ready) return ready.response as never;
      const { digest } = c.req.valid('json');
      if (!(await confirmSyncDeletes(ready.projectId, digest))) return c.json(DELETES_CHANGED, 409) as never;
      await audit(ready.loaded, 'project.git_sync.confirm_deletes', { digest });
      return c.json(await readGitSyncState(ready.loaded.row, true), 200);
    },
  );
}
