/**
 * Export settings (Config Volume Plan P7.2): the git export of a workspace's
 * config volume, for a workspace served from its volume.
 *
 * - `GET /{workspaceId}/config/export`: what the export did last, whether it
 *   is paused, and the branch it writes (`project.gitops.read`).
 * - `POST /{workspaceId}/config/export/run`: export now (`project.gitops.push`).
 * - `PUT /{workspaceId}/config/export`: pause or resume, a person's setting
 *   (`project.settings.write`, people only).
 *
 * The repository is the workspace's own: linking one is the repository
 * connection (Settings, Git), and a pause keeps it. The service is
 * `config-git-export/settings.ts`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { ConfigExportRunResultSchema, ConfigExportSettingsSchema, ConfigExportStateSchema } from '@kortix/api-contract';
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { readConfigExportState, requestConfigExportRun, setConfigExportPaused } from '../config-git-export/settings';
import { configVolumeOff } from '../config-versions/service';
import { projectsApp } from '../lib/app';
import { servedConfigVolume } from '../lib/config-volume-files';
import { assertProjectCapability, loadProjectForUser } from '../lib/http-project-access';

const Params = z.object({ workspaceId: z.string() });

/** The refusal of a paused export's run, in the config routes' shape. */
const PAUSED = {
  status: 'refused',
  http_status: 409,
  code: 'config_export_paused',
  error: 'A person paused the git export of this workspace: resume it first (PUT config/export with paused false).',
} as const;

const COMMON =
  'For a workspace served from its config volume; any other answers 409 `config_volume_off` (`status: "refused"`, `http_status`, `code`, `error`). ' +
  'A workspace the caller cannot read, or that does not exist, answers 404 `{error: "Not found"}`. ';

/** The project after the route's right `action`, when it is served from its config volume; else the answer. */
async function forExport(c: Context<AppEnv>, action: string) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
  if (!(await servedConfigVolume(loaded.row))) {
    const off = configVolumeOff();
    return { response: c.json(off.body, off.status) as Response };
  }
  return { projectId, loaded };
}

export function registerConfigExportRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/config/export',
      operationId: 'config.export.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_READ,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Read the git export of the config',
      description:
        "Each config version becomes one commit in the workspace's repository: its default branch for a managed repository, branch `kortix` for the account's own (`branch`, null with no repository). " +
        '`status` and `code` are what the export did last (null before it looked at the workspace); `up_to_date` is true when the newest exported version is the head; `paused` when a person paused it. ' +
        COMMON,
      ...auth,
      request: { params: Params },
      responses: { 200: json(ConfigExportStateSchema, 'The export of the config'), ...errors(401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forExport(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      if ('response' in ready) return ready.response as never;
      return c.json(await readConfigExportState(ready.loaded.row), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/export/run',
      operationId: 'config.export.run',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Export the config now',
      description:
        '202 `status: "due"`: the export looks at the workspace at its next tick (every 20 s) and tries a head that failed again. 200 `status: "up_to_date"`: the head is exported already, nothing runs. ' +
        '409 `config_export_paused` when a person paused the export. ' +
        COMMON,
      ...auth,
      request: { params: Params },
      responses: {
        200: json(ConfigExportRunResultSchema, 'Nothing to export'),
        202: json(ConfigExportRunResultSchema, 'The export runs at its next tick'),
        ...errors(401, 403, 404, 409),
      },
    }),
    async (c) => {
      const ready = await forExport(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      if ('response' in ready) return ready.response as never;
      const answer = await requestConfigExportRun(ready.projectId, new Date());
      if (answer === 'paused') return c.json(PAUSED, 409) as never;
      return c.json({ status: answer }, answer === 'due' ? 202 : 200) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/config/export',
      operationId: 'config.export.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['config'],
      summary: 'Pause or resume the git export of the config',
      description:
        '`paused: true` stops the export: no commit is written until a person resumes it, and the repository connection stays. `paused: false` resumes it at the next tick, and a head that failed is tried again. ' +
        'Answers the export as `GET` does. ' +
        COMMON,
      ...auth,
      request: { params: Params, body: { required: true, content: { 'application/json': { schema: ConfigExportSettingsSchema } } } },
      responses: { 200: json(ConfigExportStateSchema, 'The export of the config'), ...errors(400, 401, 403, 404, 409) },
    }),
    async (c) => {
      const ready = await forExport(c, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE);
      if ('response' in ready) return ready.response as never;
      await setConfigExportPaused(ready.projectId, c.req.valid('json').paused, ready.loaded.userId, new Date());
      return c.json(await readConfigExportState(ready.loaded.row), 200);
    },
  );
}
