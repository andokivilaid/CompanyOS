/**
 * The earlier versions of one file on a shared (live) volume.
 *
 * Storage keeps what every write replaced, for about 7 days, and reads a file
 * as it was at any point of the volume's history. It lists only some of those
 * points, never one per write: a program that writes through a mounted folder
 * (`echo > file`) names none. So this asks for the file at earlier points and
 * narrows down where each version began. That finds every version the file
 * had, whoever wrote it and however.
 *
 * A point is storage's stamp: 20 hex digits, the first 16 an ordered counter.
 */
import { DriveStorageError, type DriveVolume, getDriveVolume, listVolumeCommits, statVolumeFile } from './volumes';

export interface FileState {
  /** Storage's version of the bytes; differs after every write. */
  version: string;
  size: number;
  mtime: number;
}
/** The file at a point: null when there was none, `gone` when storage no longer reads that point. */
export type FileAt = FileState | null | 'gone';

export interface FileVersion {
  /** Reads this version back (`GET …/files/content?at=<id>`). */
  id: string;
  /** Null: the file was deleted then. */
  version: string | null;
  size: number;
  mtime: number;
}

/** Reads of storage at the same time. */
const PROBES = 8;
export const FILE_POINT = /^[0-9a-f]{20}$/;
/** The last point of a counter value: every write of it included. */
const pointOf = (n: bigint) => `${n.toString(16).padStart(16, '0')}ffff`;
const counterOf = (stamp: string) => BigInt(`0x${stamp.slice(0, 16)}`);
const sameFile = (a: FileAt, b: FileAt) => (a === null || b === null || a === 'gone' || b === 'gone' ? a === b : a.version === b.version);
/** A shell's `>` empties a file and then fills it: the empty moment is no version of anyone's. */
const passedThrough = (older: FileAt, newer: FileAt) => older !== null && older !== 'gone' && older.size === 0 && newer !== null && newer !== 'gone';

/**
 * The versions from point `from` back, newest first, the one at `from`
 * included. `complete`: storage keeps no older one.
 * One case can miss a version: before a moment without the file, only the
 * points storage lists (`listed`) are asked, so a file that was made and
 * deleted again between two of them is not seen.
 */
export async function fileHistory(
  read: (point: string) => Promise<FileAt>,
  from: string,
  opts: { limit: number; expired?: () => boolean; listed?: () => Promise<string[]> },
): Promise<{ versions: FileVersion[]; complete: boolean }> {
  const versions: FileVersion[] = [];
  let at = counterOf(from);
  let id = from;
  let now = await read(from);
  let newer: FileAt = 'gone';
  let listed: Promise<bigint[]> | null = null;
  const listedPoints = () => (listed ??= (opts.listed?.() ?? Promise.resolve([])).then((ids) => ids.filter((p) => FILE_POINT.test(p)).map(counterOf).sort((a, b) => (a < b ? 1 : -1))));
  for (;;) {
    if (now === 'gone') return { versions, complete: true };
    if (!passedThrough(now, newer)) {
      if (versions.length >= opts.limit) return { versions, complete: false };
      versions.push({ id, version: now?.version ?? null, size: now?.size ?? 0, mtime: now?.mtime ?? 0 });
    }
    if (opts.expired?.()) return { versions, complete: false };
    const before = await lastBefore(read, at, now, listedPoints, opts.expired);
    if (before === 'expired') return { versions, complete: false };
    if (!before) {
      // Only "no file" all the way back: it never was.
      if (versions.length === 1 && versions[0]!.version === null) versions.pop();
      // The first version's own beginning is no deleted file.
      else if (versions.at(-1)?.version === null) versions.pop();
      return { versions, complete: true };
    }
    newer = now;
    ({ at, state: now } = before);
    id = pointOf(at);
  }
}

/** The last counter value before `at` where the file was not `now`; null when there is none storage still reads. */
async function lastBefore(
  read: (point: string) => Promise<FileAt>,
  at: bigint,
  now: FileAt,
  listed: () => Promise<bigint[]>,
  expired?: () => boolean,
): Promise<{ at: bigint; state: FileAt } | 'expired' | null> {
  // `same`: the oldest value known to hold `now`. `other`: the newest known not to.
  let same = at;
  let other: { at: bigint; state: FileAt } | null = null;
  const probe = async (points: bigint[]) => {
    const states = await Promise.all(points.map((p) => read(pointOf(p))));
    for (const [i, state] of states.entries()) {
      if (!sameFile(state, now)) {
        other = { at: points[i]!, state };
        return;
      }
      same = points[i]!;
    }
  };
  // "No file" reads the same before the file was made and after it was deleted, so a step could jump over
  // its whole life: ask at the points storage lists first.
  if (now === null) {
    const points = (await listed()).filter((p) => p < at);
    for (let i = 0; i < points.length && !other; i += PROBES) {
      if (expired?.()) return 'expired';
      await probe(points.slice(i, i + PROBES));
    }
  }
  // Back in growing steps: most versions are recent, and the counter's pace is storage's own.
  for (let step = 1n; !other; ) {
    if (expired?.()) return 'expired';
    const points: bigint[] = [];
    for (; points.length < PROBES && at >= step; step *= 8n) points.push(at - step);
    const last = points.length < PROBES && same > 0n;
    if (last && points.at(-1) !== 0n) points.push(0n);
    if (points.length) await probe(points);
    if (last && !other) return null;
    if (!points.length) return null;
  }
  // Then between the two, a ninth at a time.
  for (;;) {
    const found = other as { at: bigint; state: FileAt };
    const gap = same - found.at;
    if (gap <= 1n) return found.state === 'gone' ? null : found;
    if (expired?.()) return 'expired';
    const parts = gap - 1n < BigInt(PROBES) ? gap : BigInt(PROBES + 1);
    const points: bigint[] = [];
    for (let i = 1n; i < parts; i++) points.push(same - (gap * i) / parts);
    await probe(points);
  }
}

/** How long one history answer may search. */
const SEARCH_MS = 15_000;
const LISTED_POINTS = 100;

/**
 * {@link fileHistory} of `path` on the volume, from `before` (an id of an
 * earlier answer) or from now. Null: the volume is not a shared one. Such a
 * volume keeps both copies when two sessions write one file.
 */
export async function volumeFileHistory(
  volume: DriveVolume,
  path: string,
  opts: { limit: number; before?: string },
): Promise<{ versions: FileVersion[]; complete: boolean } | null> {
  const info = await getDriveVolume(volume);
  if (info.type !== 'sharedfs') return null;
  const from = opts.before ?? info.head_stamp;
  if (!from || !FILE_POINT.test(from)) return { versions: [], complete: true };
  const until = Date.now() + SEARCH_MS;
  return fileHistory((point) => fileAt(volume, path, point), from, {
    limit: opts.limit,
    expired: () => Date.now() > until,
    listed: async () => (await listVolumeCommits(volume, LISTED_POINTS)).map((commit) => commit.id),
  });
}

async function fileAt(volume: DriveVolume, path: string, point: string): Promise<FileAt> {
  try {
    const stat = await statVolumeFile(volume, path, point);
    // Storage names a version for every file of a shared volume; without one, size and time tell two apart.
    return stat.type === 'file' ? { version: stat.version ?? `${stat.size}:${stat.mtime}`, size: stat.size, mtime: stat.mtime } : null;
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'read_point_gone') return 'gone';
    // A parent that was a file then (`not_a_directory`) holds no file either.
    if (err instanceof DriveStorageError && (err.status === 404 || err.code === 'not_a_directory')) return null;
    throw err;
  }
}
