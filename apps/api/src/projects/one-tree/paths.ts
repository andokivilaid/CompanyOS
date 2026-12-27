/**
 * Where each file of `/Project` goes when a workspace gets `config_one_tree`
 * (One Tree Plan P5), as pure functions:
 *
 *   /Project/Memory/<path>  → /Memory/<path>, in Files
 *   /Project/Apps/<path>    → apps/<path>, on the config volume
 *   /Project/<path>         → <path>, on the config volume
 *
 * Two files can claim one path (`Apps/x` and `apps/x`; a file the volume
 * holds already). The same bytes are one file. Different bytes are a
 * collision, and so are a file and a folder at one path: the switch refuses.
 */
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR, WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import { isContentPath } from '../config-source/config-paths';
import { normalizeTreePath } from '../git/mirror';

/** Why a file of `/Project` has no place on the config volume. */
export type LeftOutReason =
  /** Over the config volume's file limit. */
  | 'too_large'
  | 'symlink'
  /** The volume, or git, refuses the path. */
  | 'path_rejected'
  /** A `/Project/memory` folder beside `/Project/Memory`: `memory/` is never on the volume. */
  | 'memory_path'
  /** A config reader would read it there (an agent, a skill): it would change what the workspace runs. */
  | 'config_path';

export interface MovingFile {
  drivePath: string;
  size: number;
}

export type Destination = { store: 'files'; path: string } | { store: 'config'; path: string };

const under = (folder: string, path: string): string | null => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null);

/** Where the Files path `path` of the project folder is with one tree; null outside `/Project`. `/Project` itself is the whole tree (`''`). */
export function destinationOf(path: string): Destination | null {
  if (path === PROJECT_FOLDER_DIR) return { store: 'config', path: '' };
  const inside = under(PROJECT_FOLDER_DIR, path);
  if (inside === null) return null;
  const [first, ...rest] = inside.split('/');
  if (first === PROJECT_FOLDER_MEMORY_DIR) return { store: 'files', path: [WORKSPACE_MEMORY_FOLDER_DIR, ...rest].join('/') };
  if (first === PROJECT_FOLDER_APPS_DIR) return { store: 'config', path: ['apps', ...rest].join('/') };
  return { store: 'config', path: inside };
}

export interface PlannedFile<F extends MovingFile> {
  /** The repository path. */
  path: string;
  /** The files of `/Project` that claim it: more than one, or one beside `held`, are compared byte for byte. */
  sources: F[];
  /** The volume holds a file there already. */
  held: boolean;
}

export interface MovePlan<F extends MovingFile> {
  memory: Array<{ path: string; source: F }>;
  config: Array<PlannedFile<F>>;
  leftOut: Array<{ drivePath: string; reason: LeftOutReason }>;
  /** A file where another path needs a folder. */
  clashes: string[];
}

export interface MoveRules {
  maxBytes: number;
  /** A config reader reads this path. */
  isConfig(path: string): boolean;
  /** Git takes this path. */
  exportable(path: string): boolean;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function refusalOf(path: string, size: number, held: boolean, rules: MoveRules): LeftOutReason | null {
  if (isContentPath(path, { oneTree: true })) return 'memory_path';
  let normal: string | null = null;
  try {
    normal = normalizeTreePath(path);
  } catch {
    // Refused below.
  }
  if (normal !== path || !rules.exportable(path)) return 'path_rejected';
  if (size > rules.maxBytes) return 'too_large';
  return !held && rules.isConfig(path) ? 'config_path' : null;
}

/** The plan for `files` (and `links`) of `/Project` over a volume that holds `held`. Order in, order out: sorted by path. */
export function planMoves<F extends MovingFile>(files: Iterable<F>, links: readonly string[], held: ReadonlySet<string>, rules: MoveRules): MovePlan<F> {
  const plan: MovePlan<F> = { memory: [], config: [], leftOut: links.map((drivePath) => ({ drivePath, reason: 'symlink' as const })), clashes: [] };
  const claims = new Map<string, PlannedFile<F>>();
  for (const file of [...files].sort((a, b) => byText(a.drivePath, b.drivePath))) {
    const to = destinationOf(file.drivePath);
    if (!to) continue;
    if (to.store === 'files') {
      plan.memory.push({ path: to.path, source: file });
      continue;
    }
    const reason = refusalOf(to.path, file.size, held.has(to.path), rules);
    if (reason) {
      plan.leftOut.push({ drivePath: file.drivePath, reason });
      continue;
    }
    const claim = claims.get(to.path);
    if (claim) claim.sources.push(file);
    else claims.set(to.path, { path: to.path, sources: [file], held: held.has(to.path) });
  }
  plan.config = [...claims.values()].sort((a, b) => byText(a.path, b.path));
  plan.leftOut.sort((a, b) => byText(a.drivePath, b.drivePath));
  const all = new Set([...held, ...claims.keys()]);
  const clashes = new Set<string>();
  for (const path of all) {
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at);
      if (all.has(folder) && (claims.has(folder) || claims.has(path))) clashes.add(folder);
    }
  }
  plan.clashes = [...clashes].sort(byText);
  return plan;
}
