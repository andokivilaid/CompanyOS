// Computes a change request's risk and readiness off the request path and
// stores it in `change_requests.metadata.risk`.
//
// One computation refreshes the mirror, runs the merge classification (the
// manifest check and the secret scan, up to 10 s), lists the changed files and
// previews the merge. The Review list polls every 8 s and reads only the stored
// value; when it finds a value missing, computed for another head, or 10
// minutes old, it asks for a computation here and shows the old value
// meanwhile. A rating reads the base tip, the head tip and the rules only, so
// a computation first resolves the two tips: when neither moved and the rules
// are the same, the stored rating stands and only its time is written. The
// merge itself never trusts the stored value: it classifies again.

import { and, desc, eq, notLike, sql, type SQL } from 'drizzle-orm';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { logger } from '../lib/logger';
import { HELD_HEAD_REF_PREFIX, isHeldChangeRequest } from './change-requests';
import { classifyCommits, resolveMergeTips, type MergeClassification, type MergeTips } from './change-request-governance';
import {
  RISK_RULES_VERSION,
  rateChangeRisk,
  changeFileKinds,
  storedRiskOf,
  type ChangeFileKind,
  type ChangeRiskLevel,
  type ChangeRiskReason,
  type RiskFileChange,
  type StoredChangeRisk,
} from './change-request-risk';
import { parseRawDiff } from './git/commits';
import { previewMerge } from './git/merge';
import { refreshMirror, runGit } from './git/mirror';
import type { GitBackedProject } from './git/types';
import { withProjectGitAuth } from './lib/git';
import { loadProjectRow } from './lib/project-access';

/** At most this many computations run at once on one API process. */
const MAX_CONCURRENT = 2;
/** A stored value older than this is checked again: the base may have moved. */
const STALE_AFTER_MS = 10 * 60 * 1000;

// replica-local: the change requests this process is computing or has queued,
// so a poll every 8 s does not start the same computation twice. Another
// replica may compute the same one; both write the same value.
const inFlight = new Set<string>();
// replica-local: work waiting for a free slot, in arrival order.
const waiting: Array<() => Promise<void>> = [];
let running = 0;

function pump() {
  while (running < MAX_CONCURRENT && waiting.length > 0) {
    const job = waiting.shift()!;
    running += 1;
    void job().finally(() => {
      running -= 1;
      pump();
    });
  }
}

/**
 * Rate what a classified merge would land: the files from the merge base to
 * the classified head, and the classification's manifest, grant and secret
 * facts. The merge route calls it for `max_risk`, on the exact commits it is
 * about to land.
 */
export async function rateClassifiedChange(
  project: GitBackedProject,
  change: MergeClassification,
): Promise<{ level: ChangeRiskLevel; reasons: ChangeRiskReason[]; files: number; lines: number; kinds: ChangeFileKind[] }> {
  const repoPath = await refreshMirror(project, false);
  const range = `${change.baseSha}...${change.headSha}`;
  const [raw, numstat] = await Promise.all([
    runGit(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', range], repoPath, false),
    runGit(['diff', '--numstat', '--no-renames', range], repoPath, false).catch(() => ({ stdout: '' })),
  ]);
  const files: RiskFileChange[] = parseRawDiff(raw.stdout).map((c) => ({
    path: c.path,
    status: c.status,
    oldMode: c.oldMode,
    newMode: c.newMode,
  }));
  let lines = 0;
  for (const line of numstat.stdout.split('\n')) {
    const [added, removed] = line.split('\t');
    lines += (Number(added) || 0) + (Number(removed) || 0);
  }
  const { level, reasons } = rateChangeRisk({
    required: change.required,
    grantsBefore: change.grantsBefore,
    grantsAfter: change.grantsAfter,
    secretFindings: change.secrets.total,
    secretsUnscanned: Boolean(change.secrets.unscanned),
    manifestPath: project.manifestPath,
    files,
    linesChanged: lines,
  });
  return { level, reasons, files: files.length, lines, kinds: changeFileKinds(files) };
}

/**
 * The stored rating when it still describes `tips`: rated for this head and
 * this base under the current rules, with a merge preview that answered. A
 * preview that failed answered neither ready nor blocked: it is tried again.
 */
function keptRisk(metadata: unknown, tips: Pick<MergeTips, 'baseSha' | 'headSha'>): StoredChangeRisk | null {
  const stored = storedRiskOf(metadata, tips.headSha);
  if (!stored || stored.base_sha !== tips.baseSha) return null;
  if (!stored.ready && !stored.blocked) return null;
  return stored;
}

/** Compute and store the risk of one change request now. */
export async function computeChangeRequestRisk(crId: string): Promise<StoredChangeRisk | null> {
  const [cr] = await db.select().from(changeRequests).where(eq(changeRequests.crId, crId)).limit(1);
  if (!cr || cr.status !== 'open') return null;
  const row = await loadProjectRow(cr.projectId);
  if (!row) return null;
  const project = await withProjectGitAuth(row);

  const tips = await resolveMergeTips(project, { baseRef: cr.baseRef, headRef: cr.headRef });
  const kept = keptRisk(cr.metadata, tips);
  if (kept) {
    const checked: StoredChangeRisk = { ...kept, computed_at: new Date().toISOString() };
    await storeRisk(crId, checked);
    return checked;
  }
  // The rating never reads which agents the merge configures: building each
  // agent's release for it cost a workspace with many agents thousands of git
  // processes a minute. Nor does it read a manifest the merge leaves as it is:
  // a kortix.yaml that imports a hundred files cost about five git processes
  // per file at each end. The merge route classifies again, with both.
  const change = await classifyCommits(
    project,
    tips.repoPath,
    { baseRef: cr.baseRef, baseSha: tips.baseSha, headSha: tips.headSha },
    { agentsChanged: false, skipUnchangedManifest: true },
  );
  const [rated, preview] = await Promise.all([
    rateClassifiedChange(project, change),
    previewMerge(project, cr.baseRef, cr.headRef).catch(() => null),
  ]);
  const { level, reasons } = rated;

  // Nothing to merge: the head is already in the base.
  const contained = preview ? preview.merge_base === preview.head_sha : false;
  const conflicts = preview?.conflicts.length ?? 0;
  const blocked = contained
    ? { code: 'nothing_to_merge' as const, count: 0 }
    : conflicts > 0
      ? { code: 'conflict' as const, count: conflicts }
      : null;

  const risk: StoredChangeRisk = {
    level,
    reasons,
    files_changed: rated.files,
    lines_changed: rated.lines,
    ready: preview !== null && blocked === null,
    blocked,
    head_sha: change.headSha,
    base_sha: change.baseSha,
    file_kinds: rated.kinds,
    rules_version: RISK_RULES_VERSION,
    computed_at: new Date().toISOString(),
  };
  await storeRisk(crId, risk);
  return risk;
}

/**
 * Merge one key into the metadata in the same UPDATE: another writer's key
 * (`requested_changes`) is never lost. `updated_at` is left alone: this is
 * bookkeeping, not activity on the change.
 */
async function storeRisk(crId: string, risk: StoredChangeRisk): Promise<void> {
  await db
    .update(changeRequests)
    .set({
      metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ risk })}::jsonb`,
    })
    .where(and(eq(changeRequests.crId, crId), eq(changeRequests.status, 'open')));
}

/** Outdated ratings one read queues at most (see {@link openChangeRequestsWithOutdatedRisk}). */
export const RISK_BACKFILL_LIMIT = 20;

/**
 * Open change requests of the project whose stored rating does not describe
 * their head under the current rules: none, older rules, or another head.
 * The Review list reads one page, and Merge all reads only rated changes, so
 * without this a change past the first page keeps an outdated
 * rating until someone scrolls to it. Never rated first, then the oldest
 * rating, so one change that never matches cannot hold the others back.
 */
export async function openChangeRequestsWithOutdatedRisk(
  projectId: string,
  extra?: SQL,
  limit = RISK_BACKFILL_LIMIT,
): Promise<string[]> {
  const rows = await db
    .select({ crId: changeRequests.crId })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        notLike(changeRequests.headRef, `${HELD_HEAD_REF_PREFIX}%`),
        sql`(
          (${changeRequests.metadata} -> 'risk' ->> 'rules_version') is distinct from ${String(RISK_RULES_VERSION)}
          or (${changeRequests.headCommitSha} is not null
              and (${changeRequests.metadata} -> 'risk' ->> 'head_sha') is distinct from ${changeRequests.headCommitSha})
        )`,
        extra,
      ),
    )
    .orderBy(sql`(${changeRequests.metadata} -> 'risk' ->> 'computed_at') asc nulls first`, desc(changeRequests.createdAt))
    .limit(limit);
  return rows.map((row) => row.crId);
}

/** Whether a stored value must be computed again for this row. Never for a held config change: it has no branch to rate. */
export function riskNeedsCompute(row: Pick<typeof changeRequests.$inferSelect, 'status' | 'metadata' | 'headCommitSha' | 'headRef'>): boolean {
  if (row.status !== 'open' || isHeldChangeRequest(row)) return false;
  const stored = storedRiskOf(row.metadata, row.headCommitSha);
  if (!stored) return true;
  return Date.now() - Date.parse(stored.computed_at) > STALE_AFTER_MS;
}

/** Ask for a computation in the background. Returns at once; repeat calls for one change are ignored. */
export function scheduleChangeRequestRisk(crId: string): void {
  if (inFlight.has(crId)) return;
  inFlight.add(crId);
  waiting.push(async () => {
    try {
      await computeChangeRequestRisk(crId);
    } catch (error) {
      logger.warn('[cr-risk] computation failed', {
        crId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlight.delete(crId);
    }
  });
  pump();
}
