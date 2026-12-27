/**
 * Which bucket holds a week of the audit archive. Pure: no config, no S3 client.
 *
 * A week lives whole in one bucket, chosen by its Monday (UTC) alone: the second bucket holds
 * [from, until), the first holds the rest. Writer and reader ask the same function, so a row is
 * never in both and the export keeps its order across the boundary. Each bucket is only ever asked
 * for its own weeks: what the other side also holds there (a copy, a probe) is not read.
 */
import type { ArchiveStore } from './archive';
import type { ArchiveReader } from './export-page';
import { weekStartOf } from './format';

/** The object store's lock modes, spelled here: shared code imports no service. */
type ObjectLockMode = 'COMPLIANCE' | 'GOVERNANCE';

export interface ArchiveBucket extends ArchiveReader, Pick<ArchiveStore, 'putLocked' | 'checksum'> {
  lockMode(): Promise<ObjectLockMode | null>;
}
export interface NextBucket {
  bucket: ArchiveBucket;
  fromWeek: string;
  untilWeek: string | null;
}

const WEEK = /^audit\/(?:_manifest\/|[^/]+\/\d{4}\/)(\d{4}-\d{2}-\d{2})\.(?:json|\d+\.jsonl\.gz)$/;

export const isArchiveWeek = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && weekStartOf(new Date(value)) === value;

interface NextSettings {
  AUDIT_ARCHIVE_BUCKET: string;
  AUDIT_ARCHIVE_NEXT_FROM_WEEK: string;
  AUDIT_ARCHIVE_NEXT_UNTIL_WEEK: string;
  AUDIT_ARCHIVE_NEXT_BUCKET: string;
  AUDIT_ARCHIVE_NEXT_REGION: string;
  AUDIT_ARCHIVE_NEXT_ENDPOINT: string;
  AUDIT_ARCHIVE_NEXT_ACCESS_KEY_ID: string;
  AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY: string;
}

/** Why the second bucket's settings cannot be used, or null: all of them unset, or complete and valid. */
export function nextArchiveProblem(s: NextSettings): string | null {
  const needed = [
    s.AUDIT_ARCHIVE_NEXT_FROM_WEEK, s.AUDIT_ARCHIVE_NEXT_BUCKET, s.AUDIT_ARCHIVE_NEXT_REGION, s.AUDIT_ARCHIVE_NEXT_ENDPOINT,
    s.AUDIT_ARCHIVE_NEXT_ACCESS_KEY_ID, s.AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY,
  ].map((value) => value.trim());
  const until = s.AUDIT_ARCHIVE_NEXT_UNTIL_WEEK.trim();
  if (!needed.some(Boolean) && !until) return null;
  if (!needed.every(Boolean)) return 'Set the week, bucket, region, endpoint and key pair of the second audit archive together.';
  if (!s.AUDIT_ARCHIVE_BUCKET.trim()) return 'Keep AUDIT_ARCHIVE_BUCKET set: it holds the earlier weeks.';
  const from = needed[0]!;
  if (!isArchiveWeek(from) || (until && !isArchiveWeek(until))) return 'An audit archive week is the date of a Monday, yyyy-mm-dd.';
  if (until && until <= from) return 'AUDIT_ARCHIVE_NEXT_UNTIL_WEEK must be later than AUDIT_ARCHIVE_NEXT_FROM_WEEK.';
  return null;
}

/** The archive over one bucket, or two. */
export function archiveOver(first: ArchiveBucket, next: NextBucket | null): ArchiveBucket & Required<Pick<ArchiveReader, 'verify'>> {
  const weekOf = (key: string): string => {
    const week = WEEK.exec(key)?.[1];
    if (!week) throw new Error(`not an audit archive key: ${key}`);
    return week;
  };
  const holder = (week: string): ArchiveBucket =>
    next && week >= next.fromWeek && (!next.untilWeek || week < next.untilWeek) ? next.bucket : first;
  const of = (key: string) => (next ? holder(weekOf(key)) : first);
  const verified = new Set<string>();

  return {
    putLocked: (input) => of(input.key).putLocked(input),
    checksum: (key) => of(key).checksum(key),
    getBytes: (key) => of(key).getBytes(key),
    async list(prefix) {
      if (!next) return first.list(prefix);
      // Both or neither: an unreachable bucket fails the export instead of shortening it.
      const sides = await Promise.all([first, next.bucket].map(async (bucket) => ({ bucket, found: await bucket.list(prefix) })));
      return sides.flatMap(({ bucket, found }) => found.filter((object) => of(object.key) === bucket));
    },
    /** Evidence needs a lock in both buckets; the weaker of the two is the archive's. */
    async lockMode() {
      const modes = await Promise.all([first, ...(next ? [next.bucket] : [])].map((bucket) => bucket.lockMode()));
      if (modes.includes(null)) return null;
      return modes.includes('GOVERNANCE') ? 'GOVERNANCE' : 'COMPLIANCE';
    },
    async verify(key, sha256) {
      const id = `${key}:${sha256}`;
      if (verified.has(id)) return;
      const held = await of(key).checksum(key);
      if (held !== Buffer.from(sha256, 'hex').toString('base64')) {
        throw new Error(`audit archive object ${key} is ${held ? 'different in' : 'missing from'} the bucket configured for its week`);
      }
      verified.add(id);
    },
  };
}
