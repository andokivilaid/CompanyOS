/**
 * Drive path leases (decision AD98).
 *
 * With `path_access` on, a move or a delete holds a lease on its paths while
 * storage works. A share on one of those paths, or a move or a delete that
 * overlaps them, answers 409 `folder_busy` until the lease goes. The move or
 * the delete reads the sharing it takes along under its lease, so no share
 * comes between that read and the rows it moves or removes, and no other
 * folder's rows land under its paths while it runs.
 *
 * A lease is a row (`kortix.drive_path_leases`). No transaction and no
 * connection is held across a storage call: a short per-drive transaction
 * lock only orders taking a lease against writing a share. The holder renews
 * `expires_at` while it works; a row past it belongs to a process that
 * stopped, and holds nothing.
 */
import { failureText } from '../shared/error-cause';
import { drivePathLeases } from '@kortix/db';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db, withDbTransaction } from '../shared/db';
import { pathWithinFolder } from './folders';

/** How long a lease holds without a renewal. */
export const DRIVE_PATH_LEASE_MS = 2 * 60_000;

/** How often a held lease renews: three renewals per lease period. */
const DRIVE_PATH_LEASE_RENEW_MS = DRIVE_PATH_LEASE_MS / 3;

/** A live lease covers the path: the route answers 409 `folder_busy`. */
export class DrivePathBusyError extends Error {
  constructor() {
    super('A move or a delete of this folder is running. Try again in a moment.');
    this.name = 'DrivePathBusyError';
  }
}

const leaseUntil = () => sql`now() + make_interval(secs => ${DRIVE_PATH_LEASE_MS / 1000})`;

/** Two path sets overlap when a path of one is a path of the other, or inside it, or holds it. */
function overlaps(held: readonly string[], paths: readonly string[]): boolean {
  return held.some((h) => paths.some((p) => pathWithinFolder(p, h) || pathWithinFolder(h, p)));
}

/** `run` under the drive's short transaction lock: taking a lease and writing a share never interleave. */
function underDriveLock<T>(driveId: string, run: () => Promise<T>): Promise<T> {
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`drive-path-leases:${driveId}`}, 0))`);
    return run();
  });
}

async function livePaths(driveId: string): Promise<string[][]> {
  const rows = await db
    .select({ paths: drivePathLeases.paths })
    .from(drivePathLeases)
    .where(and(eq(drivePathLeases.driveId, driveId), gt(drivePathLeases.expiresAt, sql`now()`)));
  return rows.map((r) => r.paths);
}

/**
 * Run `run` holding a lease on `paths` of the drive. Throws
 * {@link DrivePathBusyError} when a live lease overlaps them. The lease is
 * renewed while `run` works and removed when it settles.
 */
export async function withDrivePathLease<T>(driveId: string, paths: string[], run: () => Promise<T>): Promise<T> {
  const leaseId = await underDriveLock(driveId, async () => {
    await db.delete(drivePathLeases).where(and(eq(drivePathLeases.driveId, driveId), lte(drivePathLeases.expiresAt, sql`now()`)));
    if ((await livePaths(driveId)).some((held) => overlaps(held, paths))) throw new DrivePathBusyError();
    const [row] = await db.insert(drivePathLeases).values({ driveId, paths, expiresAt: leaseUntil() }).returning({ leaseId: drivePathLeases.leaseId });
    return row!.leaseId;
  });
  const timer = setInterval(() => {
    db.update(drivePathLeases)
      .set({ expiresAt: leaseUntil() })
      .where(eq(drivePathLeases.leaseId, leaseId))
      .catch((err) => logger.warn('[drives] a path lease renewal failed; the next one retries', { driveId, error: failureText(err) }));
  }, DRIVE_PATH_LEASE_RENEW_MS);
  try {
    return await run();
  } finally {
    clearInterval(timer);
    await db
      .delete(drivePathLeases)
      .where(eq(drivePathLeases.leaseId, leaseId))
      .catch((err) => logger.info('[drives] a path lease was not removed; it expires by itself', { driveId, error: failureText(err) }));
  }
}

/**
 * Write a share on `path` unless a live lease covers it ({@link DrivePathBusyError}).
 * A lease taken after the write sees the share: its holder reads the sharing then.
 */
export function writeOutsideDrivePathLeases<T>(driveId: string, path: string, write: () => Promise<T>): Promise<T> {
  return underDriveLock(driveId, async () => {
    if ((await livePaths(driveId)).some((held) => held.some((h) => pathWithinFolder(path, h)))) throw new DrivePathBusyError();
    return write();
  });
}
