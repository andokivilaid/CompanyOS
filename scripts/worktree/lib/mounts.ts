// Build output and dependencies that live on another disk through a bind mount
// (`ptxp work localize` puts `.next`, `node_modules` and `target` on a box's
// scratch disk). `rm -rf` of a mount point fails with EBUSY, and one EBUSY
// aborted the whole autoclean pass: on 2026-12-04 a box's scratch disk reached
// 100% because every pass stopped at the first mounted `.next`.
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sh } from './exec';

/** `\040` (space) and the other octal escapes of a mountinfo path. */
function unescapeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/** The mount points listed in `mountinfo` text (field 5 of each line). */
export function parseMountPoints(mountinfo: string): string[] {
  const out: string[] = [];
  for (const line of mountinfo.split('\n')) {
    const field = line.split(' ')[4];
    if (field) out.push(unescapeMountPath(field));
  }
  return out;
}

/** Mount points at or under `dir`, deepest first, from `mountinfo` text. */
export function mountsUnderIn(mountinfo: string, dir: string): string[] {
  const base = dir.replace(/\/+$/, '');
  return parseMountPoints(mountinfo)
    .filter((m) => m === base || m.startsWith(`${base}/`))
    .sort((a, b) => b.split('/').length - a.split('/').length);
}

function readMountinfo(): string {
  try { return readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return ''; }
}

/** Mount points at or under `dir`, deepest first. Empty where there is no `/proc` (macOS). */
export function mountsUnder(dir: string): string[] {
  return mountsUnderIn(readMountinfo(), dir);
}

/** Delete everything inside `dir` and keep `dir`: the way to free a mount point. */
function emptyDir(dir: string): void {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) rmSync(join(dir, name), { recursive: true, force: true });
}

/**
 * Delete `dir`. A mount point at or under it is emptied, which frees its disk,
 * and stays in place: the next build fills it again on the same disk.
 */
export function removeBuildDir(dir: string): void {
  for (const m of mountsUnder(dir)) emptyDir(m);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EBUSY' || mountsUnder(dir)[0] !== dir) throw err;
    // `dir` itself is the mount point, already emptied above.
  }
}

/**
 * Before a checkout is removed: empty every mount point under it, then
 * unmount it (`umount`, then `sudo -n umount`). Returns the mount points that
 * stayed mounted; `git worktree remove` then fails on them with EBUSY.
 */
export function releaseMounts(dir: string): string[] {
  const stuck: string[] = [];
  for (const m of mountsUnder(dir)) {
    emptyDir(m);
    if (sh(['umount', m]).ok || sh(['sudo', '-n', 'umount', m]).ok) continue;
    stuck.push(m);
  }
  return stuck;
}
