import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { readableSync } from './readable-sync';
import type { ReadableSync } from './router-contract';
import { syncProjectConnectors } from './sync';
import { commitManifest, loadManifestForEdit } from '../projects/lib/triggers';
import { manifestReadRefusal, rethrowConfigVolumeUnavailable, routeRefusalOf, type ConfigWriterRef } from '../projects/surface';
import { rethrowDatabaseError } from '../shared/database-errors';

export type ManifestMutationResult =
  | {
      ok: true;
      commitMessage: string | null;
      /** The writer of this attempt's save, when a route check of the mutation changed it (`heldOnDenial`). */
      writer?: ConfigWriterRef;
    }
  | {
      ok: false;
      error: string;
      status: number;
      code?: string;
      remediation?: string;
      /** Replaces the default `{ error }` response envelope. */
      body?: Record<string, unknown>;
    };

export type ManifestCommitResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      status: number;
      code?: string;
      remediation?: string;
      /** Replaces the default `{ error }` response envelope. */
      body?: Record<string, unknown>;
    };

export type EditableManifest = Awaited<ReturnType<typeof loadManifestForEdit>>;
type ManifestProject = Parameters<typeof loadManifestForEdit>[0];

function isRevisionConflict(result: ManifestCommitResult): boolean {
  return (
    !result.ok &&
    result.status === 409 &&
    /^File ".+" changed since it was read$/.test(result.error)
  );
}

const MAX_ATTEMPTS = 4;

/** The wait between attempts. Tests replace `sleep`, so no test waits on the clock. */
export const manifestRetry = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Reload and retry a manifest compare-and-swap conflict: up to 4 attempts,
 * waiting 50–100 ms × the attempt number between them, so writers that
 * collided (the web saving two rules at once, a trigger and a user) spread out
 * instead of colliding again.
 */
export async function mutateManifestWithRetry(
  project: ManifestProject,
  operation: string,
  mutate: (manifest: EditableManifest) => ManifestMutationResult | Promise<ManifestMutationResult>,
  /** Who writes: a manifest read from the config volume is saved there as this writer (`commitManifest`). */
  writer?: ConfigWriterRef,
  /** Filled with the id of the config version the save made (`commitManifest`). */
  savedVersion?: { id?: string },
): Promise<ManifestCommitResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await manifestRetry.sleep(Math.floor(50 * attempt * (1 + Math.random())));
    let manifest: EditableManifest;
    try {
      // An agent session with an open held config change edits its held copy (P4.4): its save joins that change.
      manifest = await loadManifestForEdit(project, undefined, writer ? { heldFor: writer } : undefined);
    } catch (error) {
      // A database error answers the generic 500 (the global handler): its message holds the statement and its parameters (KRTX-3422).
      rethrowDatabaseError(error);
      // A config volume outage answers its 503 (the global handler), never a 400 "cannot read".
      rethrowConfigVolumeUnavailable(error);
      // Any other failed volume read keeps its status and code: never a retry, never a save.
      const refused = manifestReadRefusal(error);
      if (refused) return { ok: false, error: refused.body.error, status: refused.status, code: refused.body.code, body: refused.body };
      return {
        ok: false,
        error: (error as Error).message || 'failed to read manifest',
        status: 400,
      };
    }

    const change = await mutate(manifest);
    if (!change.ok) return change;
    const attemptWriter = change.writer ?? writer;
    if (change.commitMessage === null) {
      // Nothing to hold: a route check that refused the writer answers its 403.
      const refused = routeRefusalOf(attemptWriter);
      if (refused) throw refused;
      return { ok: true };
    }

    const committed = await commitManifest(project, manifest, change.commitMessage, attemptWriter, savedVersion);
    const result: ManifestCommitResult =
      'error' in committed
        ? {
            ok: false,
            error: committed.error,
            status: committed.status,
            ...(committed.code ? { code: committed.code } : {}),
            ...(committed.body ? { body: committed.body } : {}),
          }
        : { ok: true };
    if (!isRevisionConflict(result)) return result;
    if (attempt === MAX_ATTEMPTS - 1) {
      return {
        ok: false,
        error: `kortix.yaml changed ${MAX_ATTEMPTS} times while ${operation}. Retry the command.`,
        status: 409,
      };
    }
  }
  throw new Error('unreachable connector manifest retry state');
}

export type CrudResult =
  | { ok: true; sync?: ReadableSync }
  // `body` overrides the default `{ error }` envelope when the failure has a
  // machine-readable contract (today: the `feature_disabled` 403).
  | { ok: false; error: string; status: number; body?: Record<string, unknown> };

export async function loadRow(projectId: string) {
  const [row] = await db.select().from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ?? null;
}

export async function mutateProjectConnectorManifest(
  projectId: string,
  accountId: string,
  operation: string,
  mutate: (manifest: EditableManifest) => ManifestMutationResult,
  /** The one connector the edit touches: only it is synced. Omit to sync all. */
  onlySlug?: string,
  /** Who writes (`mutateManifestWithRetry`). */
  writer?: ConfigWriterRef,
  /** Filled with the id of the config version the save made (`commitManifest`). */
  savedVersion?: { id?: string },
  /** True: the edit changed nothing and the database already holds it, so nothing is synced. Asked after the edit. */
  upToDate?: () => Promise<boolean>,
): Promise<CrudResult> {
  const row = await loadRow(projectId);
  if (!row) return { ok: false, error: 'project not found', status: 404 };
  const result = await mutateManifestWithRetry(row, operation, mutate, writer, savedVersion);
  if (!result.ok) return result;
  if (await upToDate?.()) return { ok: true };
  const sync = await syncProjectConnectors(projectId, accountId, onlySlug ? { onlySlugs: new Set([onlySlug]) } : {});
  return { ok: true, sync: await readableSync(sync, projectId, async () => (await writer?.())?.actor) };
}
