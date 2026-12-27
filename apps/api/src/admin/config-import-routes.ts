/**
 * Admin: import a workspace's config from git into its config volume
 * (Config Volume Plan P3.2), `POST /v1/admin/api/projects/:id/config-volume/import`.
 *
 * Operator only: `admin/index.ts` calls `registerConfigImportRoutes()` after
 * its `supabaseAuth` + `requireAdmin` gate (a platform `admin` or
 * `super_admin`); no project membership is needed. Synchronous: a config tree
 * over `CONFIG_IMPORT_ROUTE_LIMITS` (500 files, 25 MB) is refused with 413
 * `config_import_use_script` and the batch script's name. The import itself,
 * its refusals and its audit event are `projects/config-volume/import.ts`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../types';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { logger } from '../lib/logger';
import { isUuid } from '../shared/validate';
import { loadConfigImport } from '../projects/surface';

export const configImportApp = makeOpenApiApp<AppEnv>();

const ClassCounts = z.object({ manifest: z.number().int(), convention: z.number().int(), reference: z.number().int(), closure: z.number().int(), tree: z.number().int() });

const ConfigImportAnswer = z
  .object({
    project_id: z.string(),
    git_sha: z.string().openapi({ description: 'The default-branch commit the import read, pinned once.' }),
    status: z.enum(['imported', 'already_imported', 'would_import']),
    version_id: z.string().nullable().openapi({ description: 'The config volume version that holds the git config tree.' }),
    files: z.number().int(),
    bytes: z.number().int(),
    changed_files: z.number().int().openapi({ description: 'Files this import saved (new or changed); 0 when already imported.' }),
    changed_bytes: z.number().int(),
    tree_sha256: z.string().openapi({ description: 'sha256 over the sorted lines `path NUL size NUL mode NUL sha256(bytes)`.' }),
    manifest_path: z.string().nullable().openapi({ description: 'The manifest file read at `git_sha`; null when the workspace has none.' }),
    classes: ClassCounts.openapi({ description: 'Config files per class: manifest, convention (fixed folder or root file), reference (named by the manifest or a template row), closure (needed by an agent release), tree (with `config_one_tree`: a repository file no config reader reads).' }),
    links: z.number().int().openapi({ description: 'Config symlinks saved as the bytes of the file they lead to.' }),
    content_links: z.number().int().openapi({ description: 'Config symlinks whose file lies under memory/ or apps/<slug>/: workspace content saved as config.' }),
    executables: z.number().int().openapi({ description: 'Files saved with mode 0o755.' }),
    modes_unconfirmed: z
      .number()
      .int()
      .openapi({ description: 'Files whose mode the volume listing did not name (an older Platinum host): compared by size and bytes alone. The save sends git\'s mode.' }),
    timings_ms: z.object({ git: z.number(), volume_read: z.number(), save: z.number(), verify: z.number() }),
  })
  .openapi('ConfigImport');

/** Registers the import route. `admin/index.ts` calls it, then mounts the app under `/api/projects`. */
export function registerConfigImportRoutes(): void {
  configImportApp.openapi(
    createRoute({
      method: 'post',
      path: '/{id}/config-volume/import',
      operationId: 'admin.projects.config_volume.import',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['admin'],
      summary: "Import a workspace's config from git into its config volume (operator)",
      description:
        'Copies the config paths at the default-branch tip into the config volume as one version (author Import, message `Import from git <sha>`). ' +
        'Idempotent: a tree equal to the volume head writes nothing and answers `already_imported`. ' +
        '`dry_run=1` (or `true`) runs every check before the first Platinum call and answers `would_import`, writing nothing. ' +
        'Refuses before any write, with a stable `code` and the `paths` it is about: 409 `config_volume_unexported` when the flag `config_volume` is on or stored on and the volume holds a version git does not have yet, ' +
        'when the manifest does not parse (with `git_sha`, `last_good_commit` and `parse_error`: format, kind, line, column; never the file text) or its imports do not resolve, ' +
        'when a path a reader needs lies under memory/ or apps/<slug>/, when a path a reader opens by name is a symlink or lies under one, ' +
        'when a config symlink does not lead to a file, when a path is not one the volume accepts, when a volume file is no config path in git any more, or when another write moved the head; ' +
        '413 when a file is over 5 MB, the tree over 100 MB, or the tree over the route bound of 500 files and 25 MB (`config_import_use_script`: run the batch script); ' +
        '503 `base_unsupported` or `removes_unsupported` when the storage service cannot check the base version or remove files yet (nothing changed).',
      ...auth,
      request: {
        params: z.object({ id: z.string() }),
        query: z.object({
          dry_run: z
            .enum(['1', 'true', '0', 'false'])
            .optional()
            .openapi({ description: '`1` or `true`: check and size the tree, answer `would_import`, write nothing.' }),
        }),
      },
      responses: {
        200: json(ConfigImportAnswer, 'Imported, or already imported'),
        ...errors(401, 403, 404, 409, 413, 500, 502, 503),
      },
    }),
    async (c) => {
      const { id: projectId } = c.req.valid('param');
      const { dry_run } = c.req.valid('query');
      if (!isUuid(projectId)) return c.json({ error: 'Project not found', code: 'project_not_found' }, 404);
      const m = await loadConfigImport();
      const operator = c.get('userId') ?? null;
      const dryRun = dry_run === '1' || dry_run === 'true';
      try {
        const result = await m.importWorkspaceConfigFromGit(projectId, { limits: m.CONFIG_IMPORT_ROUTE_LIMITS, actor: { via: 'operator', userId: operator }, dryRun });
        logger.info(`[config-import] operator ${operator ?? '-'} imported project ${projectId}: ${result.status} ${result.version_id ?? '-'} from git ${result.git_sha}`);
        return c.json({ ...result, project_id: projectId }, 200);
      } catch (err) {
        const answer = m.configImportHttpAnswer(err, projectId);
        if (!answer) throw err;
        if (err instanceof m.ConfigImportRefusedError) logger.info(`[config-import] operator ${operator ?? '-'}: project ${projectId} refused ${err.code}`);
        return c.json(answer.body, answer.status);
      }
    },
  );
}
