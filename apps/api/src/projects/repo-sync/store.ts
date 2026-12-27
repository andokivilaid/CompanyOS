/**
 * The database half of GitHub sync: the link of a workspace, its lease, the
 * state both sides held last per path, and the conflicts.
 */
import { configVolumes, repoSyncConflicts, repoSyncFiles, repoSyncLinks } from '@kortix/db';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, ne, not, or, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { qualifiedColumn } from '../../shared/sql-qualified-column';
import { projectsView } from '../../workspaces/rows';
import type { ProjectRow } from '../lib/serializers';
import { unfinishedSwitch } from '../one-tree/intent';
import type { Copy, FileMode, SyncSide } from './plan';

export type SyncLink = typeof repoSyncLinks.$inferSelect;

/** How long a pass holds its link without renewing: a stopped process frees it after this. */
export const LEASE_MS = 3 * 60_000;
const ROWS_PER_STATEMENT = 1_000;

/** Another pass took the link over (this one's lease ran out). */
export class SyncLeaseLostError extends Error {
  constructor() {
    super('Another sync pass took this workspace over');
    this.name = 'SyncLeaseLostError';
  }
}

const ofProject = (projectId: string) => and(eq(repoSyncLinks.projectId, projectId), eq(repoSyncLinks.target, 'workspace'));
const leaseEnd = () => sql`now() + make_interval(secs => ${LEASE_MS / 1000})`;

export async function findSyncLink(projectId: string): Promise<SyncLink | null> {
  const [link] = await db.select().from(repoSyncLinks).where(ofProject(projectId)).limit(1);
  return link ?? null;
}

/** GitHub sync is on for the workspace: its config goes to the default branch with the sync, not with the one-way export. */
export async function repoSyncEnabled(projectId: string): Promise<boolean> {
  return (await findSyncLink(projectId))?.enabled === true;
}

/** The links to look at now, the longest unseen first; never an archived workspace's, nor one whose switch to one tree has not stored its flag. */
export async function dueSyncLinks(limit: number): Promise<SyncLink[]> {
  const rows = await db
    .select({ link: repoSyncLinks })
    .from(repoSyncLinks)
    .innerJoin(projectsView, eq(projectsView.projectId, repoSyncLinks.projectId))
    .where(
      and(
        repoSyncLinks.enabled,
        ne(projectsView.status, 'archived'),
        not(unfinishedSwitch(repoSyncLinks.projectId)),
        or(isNull(repoSyncLinks.nextAttemptAt), lte(repoSyncLinks.nextAttemptAt, sql`now()`)),
        or(isNull(repoSyncLinks.leaseUntil), lte(repoSyncLinks.leaseUntil, sql`now()`)),
      ),
    )
    .orderBy(sql`${repoSyncLinks.lastCheckedAt} asc nulls first`, asc(repoSyncLinks.linkId))
    .limit(limit);
  return rows.map((row) => row.link);
}

/** `config_one_tree` as the row stores it, as text; empty: not stored. */
const storedOneTree = (metadata: unknown): string => String((metadata as { experimental?: Record<string, unknown> } | null)?.experimental?.config_one_tree ?? '');

/**
 * Take the link for one pass; null when another pass holds it, or it was
 * turned off. `as`: the workspace the pass was planned for; null too when it
 * went to one tree since, or is on its way there. Part of the claim, because
 * a whole switch fits between the read of the workspace and this.
 */
export async function claimSyncLink(linkId: string, as?: Pick<ProjectRow, 'metadata'>): Promise<SyncLink | null> {
  const planned = as
    ? and(
        not(unfinishedSwitch(repoSyncLinks.projectId)),
        sql`exists (select 1 from ${projectsView} where ${projectsView.projectId} = ${qualifiedColumn(repoSyncLinks.projectId)} and coalesce(${projectsView.metadata} -> 'experimental' ->> 'config_one_tree', '') = ${storedOneTree(as.metadata)})`,
      )
    : undefined;
  const [claimed] = await db
    .update(repoSyncLinks)
    .set({ leaseId: crypto.randomUUID(), leaseUntil: leaseEnd(), lastCheckedAt: sql`now()` })
    .where(and(eq(repoSyncLinks.linkId, linkId), planned, repoSyncLinks.enabled, or(isNull(repoSyncLinks.leaseUntil), lte(repoSyncLinks.leaseUntil, sql`now()`))))
    .returning();
  return claimed ?? null;
}

/** The link as it was claimed: a person who turns the sync on or off meanwhile takes it from the pass. */
const held = (link: SyncLink) => and(eq(repoSyncLinks.linkId, link.linkId), eq(repoSyncLinks.leaseId, link.leaseId!), link.enabled ? repoSyncLinks.enabled : not(repoSyncLinks.enabled));

/**
 * Take the workspace's link for one pass a switch of `config_volume` runs
 * itself (./once.ts), whether the sync is on or off; it stays as it is. Made
 * when there is none, and emptied when it followed another repository. Null:
 * a pass holds it.
 */
export async function claimLinkOnce(projectId: string, remoteKey: string): Promise<SyncLink | null> {
  await db.insert(repoSyncLinks).values({ projectId, remoteKey, enabled: false }).onConflictDoNothing({ target: [repoSyncLinks.projectId, repoSyncLinks.target] });
  const [link] = await db
    .update(repoSyncLinks)
    .set({ leaseId: crypto.randomUUID(), leaseUntil: leaseEnd() })
    .where(and(ofProject(projectId), or(isNull(repoSyncLinks.leaseUntil), lte(repoSyncLinks.leaseUntil, sql`now()`))))
    .returning();
  if (!link || link.remoteKey === remoteKey) return link ?? null;
  // An enabled link of another repository is the owner's to change (`repository_changed`).
  if (link.enabled) return link;
  await db.delete(repoSyncFiles).where(eq(repoSyncFiles.linkId, link.linkId));
  const [emptied] = await db.update(repoSyncLinks).set({ remoteKey, ...NO_STATE }).where(held(link)).returning();
  return emptied ?? null;
}

const NO_STATE = { commitSha: null, configVersionId: null, seenCommitSha: null, seenVersionId: null, seenFolderToken: null } as const;

/**
 * The switch to the config volume (projects/config-switch) made Kortix equal
 * to the branch at `at.commit` without a pass: `records` are the last state
 * both sides held, so the next pass, whenever it runs, tells a file deleted
 * in Kortix from one that is new in git. `at` null: only `/Project` was made
 * equal, and what is on record of the config stays.
 */
export async function recordSwitchedState(projectId: string, remoteKey: string, records: readonly FileRecord[], at: { commit: string; version: string } | null): Promise<void> {
  await db.insert(repoSyncLinks).values({ projectId, remoteKey, enabled: false }).onConflictDoNothing({ target: [repoSyncLinks.projectId, repoSyncLinks.target] });
  const link = (await findSyncLink(projectId))!;
  await db.delete(repoSyncFiles).where(and(eq(repoSyncFiles.linkId, link.linkId), at ? undefined : eq(repoSyncFiles.side, 'folder')));
  await writeSyncFiles(link.linkId, records);
  if (!at) return;
  await db
    .update(repoSyncLinks)
    .set({ ...NO_STATE, ...(link.enabled ? {} : { remoteKey }), commitSha: at.commit, configVersionId: at.version, seenCommitSha: at.commit, updatedAt: sql`now()` })
    .where(eq(repoSyncLinks.linkId, link.linkId));
}

/** Keep the lease. Throws {@link SyncLeaseLostError} when it is gone, or a person turned the sync off. */
export async function renewSyncLease(link: SyncLink): Promise<void> {
  const [row] = await db.update(repoSyncLinks).set({ leaseUntil: leaseEnd() }).where(held(link)).returning({ linkId: repoSyncLinks.linkId });
  if (!row) throw new SyncLeaseLostError();
}

export type SyncLinkWrite = Partial<Omit<typeof repoSyncLinks.$inferInsert, 'linkId' | 'projectId' | 'target' | 'leaseId' | 'leaseUntil' | 'nextAttemptAt'>> & {
  /** Milliseconds until the next pass may run; null: the next tick. */
  retryInMs?: number | null;
};

const columns = ({ retryInMs, ...set }: SyncLinkWrite) => ({
  ...set,
  ...(retryInMs !== undefined ? { nextAttemptAt: retryInMs === null ? null : sql`now() + make_interval(secs => ${retryInMs / 1000})` } : {}),
  updatedAt: sql`now()`,
});

/** Write what the pass learned, while it still holds the link; `done` gives the link back. */
export async function writeSyncLink(link: SyncLink, set: SyncLinkWrite, opts: { done?: boolean } = {}): Promise<void> {
  await db
    .update(repoSyncLinks)
    .set({ ...columns(set), ...(opts.done ? { leaseId: null, leaseUntil: null } : {}) })
    .where(held(link));
}

/** The link was looked at, and nothing moved. */
export async function touchSyncLink(linkId: string): Promise<void> {
  await db.update(repoSyncLinks).set({ lastCheckedAt: sql`now()` }).where(eq(repoSyncLinks.linkId, linkId));
}

/** The next tick runs a pass, whatever the last one saw. */
export async function makeRepoSyncDue(projectId: string): Promise<void> {
  await db.update(repoSyncLinks).set({ pending: true, nextAttemptAt: null, updatedAt: sql`now()` }).where(ofProject(projectId));
}

/**
 * Turn the sync on for `userId`. `remoteKey` names the repository and branch:
 * a link that followed another one starts again, with no state on record.
 */
export async function enableSyncLink(projectId: string, userId: string, remoteKey: string): Promise<void> {
  const on = {
    enabled: true,
    enabledBy: userId,
    enabledAt: sql`now()`,
    remoteKey,
    pending: true,
    status: 'new',
    lastErrorCode: null,
    lastErrorMessage: null,
    lastErrorPaths: null,
    deletes: null,
    deletesConfirmed: null,
    attempts: 0,
    nextAttemptAt: null,
    updatedAt: sql`now()`,
  } as const;
  await db.transaction(async (tx) => {
    await tx.insert(repoSyncLinks).values({ projectId }).onConflictDoNothing({ target: [repoSyncLinks.projectId, repoSyncLinks.target] });
    const [link] = await tx.select().from(repoSyncLinks).where(ofProject(projectId)).for('update');
    if (!link || (link.enabled && link.remoteKey === remoteKey)) return;
    const moved = link.remoteKey !== null && link.remoteKey !== remoteKey;
    if (moved) await tx.delete(repoSyncFiles).where(eq(repoSyncFiles.linkId, link.linkId));
    await tx
      .update(repoSyncLinks)
      .set({ ...on, ...(moved ? NO_STATE : {}) })
      .where(eq(repoSyncLinks.linkId, link.linkId));
  });
}

/** Turn the sync off. Answers whether it was on. The link keeps its state for the next time. */
export async function disableSyncLink(projectId: string): Promise<boolean> {
  const rows = await db
    .update(repoSyncLinks)
    .set({ enabled: false, leaseId: null, leaseUntil: null, updatedAt: sql`now()` })
    .where(and(ofProject(projectId), repoSyncLinks.enabled))
    .returning({ linkId: repoSyncLinks.linkId });
  return rows.length > 0;
}

/** A person confirms the delete with `digest`: true when that is the one that waits. */
export async function confirmSyncDeletes(projectId: string, digest: string): Promise<boolean> {
  const rows = await db
    .update(repoSyncLinks)
    .set({ deletesConfirmed: digest, pending: true, nextAttemptAt: null, updatedAt: sql`now()` })
    .where(and(ofProject(projectId), repoSyncLinks.enabled, sql`${repoSyncLinks.deletes} ->> 'digest' = ${digest}`))
    .returning({ linkId: repoSyncLinks.linkId });
  return rows.length > 0;
}

/** The config volume head on record: one indexed read, for the check whether anything moved. */
export async function recordedConfigHead(projectId: string): Promise<string | null> {
  const [row] = await db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, projectId)).limit(1);
  return row?.head ?? null;
}

// ─── Files ──────────────────────────────────────────────────────────────────

/** The last state both sides held of one path, and why it is left out now. */
export interface FileRecord {
  path: string;
  side: SyncSide;
  /** Null: no file on either side (a held path that never synced). */
  copy: Copy | null;
  stamp: string | null;
  hold: { reason: string; key: string } | null;
}

export async function readSyncFiles(linkId: string): Promise<Map<string, FileRecord>> {
  const rows = await db.select().from(repoSyncFiles).where(eq(repoSyncFiles.linkId, linkId));
  return new Map(
    rows.map((row) => [
      row.path,
      {
        path: row.path,
        side: row.side as SyncSide,
        copy: row.oid && row.mode ? { oid: row.oid, mode: row.mode as FileMode } : null,
        stamp: row.stamp,
        hold: row.holdReason ? { reason: row.holdReason, key: row.holdKey ?? '' } : null,
      },
    ]),
  );
}

export async function writeSyncFiles(linkId: string, records: readonly FileRecord[]): Promise<void> {
  for (let i = 0; i < records.length; i += ROWS_PER_STATEMENT) {
    const values = records.slice(i, i + ROWS_PER_STATEMENT).map((r) => ({
      linkId,
      path: r.path,
      side: r.side,
      oid: r.copy?.oid ?? null,
      mode: r.copy?.mode ?? null,
      stamp: r.stamp,
      holdReason: r.hold?.reason ?? null,
      holdKey: r.hold?.key ?? null,
    }));
    const next = (column: string) => sql.raw(`excluded.${column}`);
    await db
      .insert(repoSyncFiles)
      .values(values)
      .onConflictDoUpdate({
        target: [repoSyncFiles.linkId, repoSyncFiles.path],
        set: { side: next('side'), oid: next('oid'), mode: next('mode'), stamp: next('stamp'), holdReason: next('hold_reason'), holdKey: next('hold_key'), updatedAt: sql`now()` },
      });
  }
}

/**
 * The config files whose copy was checked at one of `from` did not change up
 * to version `to`: their records say so in one statement. A config record's
 * `stamp` is the version its copy was last seen equal at.
 */
export async function moveConfigStamps(linkId: string, from: ReadonlyArray<string | null>, to: string): Promise<void> {
  const versions = from.filter((version): version is string => version !== null && version !== to);
  if (!versions.length) return;
  await db
    .update(repoSyncFiles)
    .set({ stamp: to })
    .where(and(eq(repoSyncFiles.linkId, linkId), eq(repoSyncFiles.side, 'config'), inArray(repoSyncFiles.stamp, versions)));
}

/**
 * The switch to one tree (projects/one-tree/move.ts): every `/Project` file
 * but memory is on the config volume now, so its record says so and keeps the
 * last copy both sides held. Without it the next pass had no common state and
 * could not tell a deletion from a new file. A file the volume does not hold
 * (`leftOut`) loses its record: its absence there is no deletion.
 */
export async function moveFolderRecordsToConfig(linkId: string, leftOut: readonly string[]): Promise<void> {
  await removeSyncFiles(linkId, leftOut);
  const moved = and(eq(repoSyncFiles.linkId, linkId), eq(repoSyncFiles.side, 'folder'), sql`${repoSyncFiles.path} not like 'memory/%'`);
  await db.delete(repoSyncFiles).where(and(moved, isNull(repoSyncFiles.oid)));
  await db.update(repoSyncFiles).set({ side: 'config', stamp: null, holdReason: null, holdKey: null, updatedAt: sql`now()` }).where(moved);
}

export async function removeSyncFiles(linkId: string, paths: readonly string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += ROWS_PER_STATEMENT) {
    await db.delete(repoSyncFiles).where(and(eq(repoSyncFiles.linkId, linkId), inArray(repoSyncFiles.path, paths.slice(i, i + ROWS_PER_STATEMENT))));
  }
}

export interface HeldFile {
  path: string;
  reason: string;
}

/** The files the sync leaves out: the first `limit` by path, and how many there are. */
export async function listHeldFiles(linkId: string, limit: number): Promise<{ files: HeldFile[]; total: number }> {
  const heldRows = and(eq(repoSyncFiles.linkId, linkId), isNotNull(repoSyncFiles.holdReason));
  const [files, [count]] = await Promise.all([
    db.select({ path: repoSyncFiles.path, reason: repoSyncFiles.holdReason }).from(repoSyncFiles).where(heldRows).orderBy(asc(repoSyncFiles.path)).limit(limit),
    db.select({ n: sql<number>`count(*)::int` }).from(repoSyncFiles).where(heldRows),
  ]);
  return { files: files.map((f) => ({ path: f.path, reason: f.reason! })), total: count?.n ?? 0 };
}

// ─── Conflicts ──────────────────────────────────────────────────────────────

export interface ConflictRecord {
  path: string;
  side: SyncSide;
  winner: 'github' | 'kortix';
  reason: 'newer' | 'edit_kept' | 'invalid';
  commitSha: string | null;
  versionId: string | null;
}

/** Conflicts kept per link: the newest ones. */
const CONFLICTS_KEPT = 500;

export async function recordConflicts(linkId: string, conflicts: readonly ConflictRecord[]): Promise<void> {
  if (!conflicts.length) return;
  for (let i = 0; i < conflicts.length; i += ROWS_PER_STATEMENT) {
    await db.insert(repoSyncConflicts).values(conflicts.slice(i, i + ROWS_PER_STATEMENT).map((conflict) => ({ linkId, ...conflict })));
  }
  await db.execute(sql`
    delete from ${repoSyncConflicts}
     where ${repoSyncConflicts.linkId} = ${linkId}
       and ${repoSyncConflicts.conflictId} in (
         select c.conflict_id from ${repoSyncConflicts} c where c.link_id = ${linkId} order by c.created_at desc, c.conflict_id desc offset ${CONFLICTS_KEPT})`);
}

export async function listConflicts(linkId: string, limit: number) {
  return db
    .select()
    .from(repoSyncConflicts)
    .where(eq(repoSyncConflicts.linkId, linkId))
    .orderBy(desc(repoSyncConflicts.createdAt), desc(repoSyncConflicts.conflictId))
    .limit(limit);
}
