/**
 * Which symlinks of the repository only repeat files that move anyway
 * (`.claude/skills` -> `../.agents/skills`). Files has no links, so none is
 * copied, and a link that leads to content the workspace would lose stops the
 * switch. A repeating link loses no content: the files are there, at their own
 * paths. The report still names it.
 *
 * A path the config opens by name through a link is not this case: the config
 * import refuses it (`config_import_symlink_unsupported`).
 */
import { posix } from 'node:path';
import { MAX_LINK_HOPS, readSmallBlobs } from '../config-source/git-import';
import type { GitTreePath } from '../config-volume/project-folder-import';

/** The symlinks of `tree` that lead to a file of `moves`, or to a folder whose files are all in `moves` (at least one; a link in it is judged by itself). */
export async function repeatingLinks(repoPath: string, tree: readonly GitTreePath[], moves: ReadonlySet<string>): Promise<Set<string>> {
  const links = tree.filter((entry) => entry.mode === '120000');
  if (!links.length) return new Set();
  const texts = await readSmallBlobs(repoPath, links.map((link) => link.oid));
  const targets = new Map(links.map((link) => [link.path, texts.get(link.oid) ?? '']));
  /** Per folder, whether every file in it moves. */
  const whole = new Map<string, boolean>();
  for (const { path, mode } of tree) {
    if (mode === '120000') continue;
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) whole.set(dir, (whole.get(dir) ?? true) && moves.has(path));
  }
  return new Set(
    [...targets.keys()].filter((link) => {
      const end = follow(link, targets);
      return end !== null && (moves.has(end) || whole.get(end) === true);
    }),
  );
}

/** Where `path` ends once every link on it is followed; null out of the repository, at its root, and past {@link MAX_LINK_HOPS}. */
function follow(path: string, targets: ReadonlyMap<string, string>): string | null {
  let at = path;
  for (let hops = 0; ; hops++) {
    const segments = at.split('/');
    const length = segments.findIndex((_, i) => targets.has(segments.slice(0, i + 1).join('/'))) + 1;
    if (!length) return at;
    const link = segments.slice(0, length).join('/');
    const text = targets.get(link)!;
    if (hops === MAX_LINK_HOPS || !text || text.startsWith('/')) return null;
    at = posix.join(posix.dirname(link), text, ...segments.slice(length)).replace(/\/$/, '');
    if (at === '.' || at === '..' || at.startsWith('../')) return null;
  }
}
