/**
 * The access of the files that move from `/Project` to the config volume
 * (One Tree Plan P5), as pure functions over rows.
 *
 * Access is the highest level of the rows on a file's path and the folders
 * above it, and no row lowers another. So a file that lands below a folder
 * somebody edits would open to them. The plan keeps, for each audience (the
 * workspace, a role, a person, a team, an agent) and each file:
 * - a file that moves: the level the audience had on it in `/Project`;
 * - a file that was on the volume: the level it had there.
 *
 * It narrows each row that would lift a moved file: the row gives way to one
 * at the level those files had, and to rows at its own level on the smallest
 * set of paths that hold the rest. Then it adds rows where a moved file has
 * less than it had. {@link accessChanges} proves the result file by file.
 */

export type TreeLevel = 'list' | 'read' | 'write' | 'manage';
const RANK: Record<TreeLevel, number> = { list: 1, read: 2, write: 3, manage: 4 };
const rank = (level: TreeLevel | null): number => (level ? RANK[level] : 0);

/** One row of one audience. `audience` is an opaque key. */
export interface TreeRow {
  audience: string;
  path: string;
  level: TreeLevel;
}

/** One file, at the tree path its level stands on (iam/path-access.ts `levelTreePath`). */
export interface TreeFile {
  tree: string;
  /** Its Files paths in `/Project`; none for a file the volume held. */
  from: readonly string[];
}

export interface AccessInput {
  /** The root of the tree (`/Config`): no row is ever added there but one that narrows a row there. */
  root: string;
  /** The rows on the config volume. */
  rows: readonly TreeRow[];
  moved: readonly TreeFile[];
  /** The tree paths of the files the volume held. */
  held: readonly string[];
  /** Folders that keep a row's level although no file moves there and none may be in them yet. */
  fixed: readonly string[];
  /** Each audience's level on every file of `/Project`, by its project rights. */
  base: ReadonlyMap<string, TreeLevel>;
  /** The rows stored in `/Project`, by Files path. */
  shares: readonly TreeRow[];
  /** The tree path of a Files path in `/Project`. */
  treeOf(drivePath: string): string | null;
}

export interface AccessPlan {
  /** The rows each audience holds after, for the audiences that change. */
  after: Map<string, Map<string, TreeLevel>>;
  /** Shares on a folder that holds no file: the volume has no empty folder. */
  empty: TreeRow[];
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));

/** The best level `rows` give at `path`. */
export function levelAt(rows: ReadonlyMap<string, TreeLevel>, path: string): TreeLevel | null {
  let best: TreeLevel | null = null;
  for (let at = path; at; at = parentOf(at)) {
    const level = rows.get(at);
    if (level && rank(level) > rank(best)) best = level;
  }
  return best;
}

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * The fewest paths at or below `top` that cover every path of `want` and
 * none of `avoid`. A path in both is left out: nothing tells them apart.
 */
export function cover(top: string, want: Iterable<string>, avoid: Iterable<string>, neverTop = false): string[] {
  const wanted = new Set<string>();
  const above = (paths: Iterable<string>, leaves?: Set<string>) => {
    const out = new Set<string>();
    for (const path of paths) {
      if (!within(path, top)) continue;
      leaves?.add(path);
      for (let at = path; at.length >= top.length; at = parentOf(at)) out.add(at);
    }
    return out;
  };
  const wants = above(want, wanted);
  const avoids = above(avoid);
  if (!wants.size) return [];
  const children = new Map<string, string[]>();
  for (const path of wants) if (path !== top) children.set(parentOf(path), [...(children.get(parentOf(path)) ?? []), path]);
  const out: string[] = [];
  const visit = (path: string) => {
    if (!avoids.has(path) && !(neverTop && path === top)) {
      out.push(path);
      return;
    }
    for (const child of children.get(path) ?? []) visit(child);
  };
  visit(top);
  return out.sort();
}

/** What each audience has on a moved file today. */
function hadOn(input: AccessInput): (audience: string, file: TreeFile) => TreeLevel | null {
  const shares = new Map<string, Map<string, TreeLevel>>();
  for (const share of input.shares) put(shares, share);
  return (audience, file) => {
    let best = input.base.get(audience) ?? null;
    const own = shares.get(audience);
    // Two files with one content become one: whoever had less on either keeps the less.
    if (own) {
      const levels = file.from.map((path) => levelAt(own, path));
      const least = levels.reduce<TreeLevel | null>((a, b) => (rank(a) <= rank(b) ? a : b), levels[0] ?? null);
      if (rank(least) > rank(best)) best = least;
    }
    return best;
  };
}

function put(into: Map<string, Map<string, TreeLevel>>, { audience, path, level }: TreeRow): void {
  const rows = into.get(audience) ?? new Map<string, TreeLevel>();
  if (rank(level) > rank(rows.get(path) ?? null)) rows.set(path, level);
  into.set(audience, rows);
}

export function planAccess(input: AccessInput): AccessPlan {
  const had = hadOn(input);
  const before = new Map<string, Map<string, TreeLevel>>();
  for (const row of input.rows) put(before, row);
  const audiences = new Set([...before.keys(), ...input.base.keys(), ...input.shares.map((s) => s.audience)]);
  const after = new Map<string, Map<string, TreeLevel>>();
  for (const audience of audiences) {
    const old = before.get(audience) ?? new Map<string, TreeLevel>();
    const next = new Map(old);
    const levels = input.moved.map((file) => ({ tree: file.tree, level: had(audience, file) }));
    narrow(input, next, levels);
    widen(input, next, levels, input.shares.filter((s) => s.audience === audience));
    if (!sameRows(old, next)) after.set(audience, next);
  }
  const empty = input.shares.filter((s) => !input.moved.some((f) => f.from.some((path) => within(path, s.path))));
  return { after, empty };
}

/** Lower each row of `rows` that lifts a moved file over the level it had. */
function narrow(input: AccessInput, rows: Map<string, TreeLevel>, moved: ReadonlyArray<{ tree: string; level: TreeLevel | null }>): void {
  // Deepest first: a row a wider one leaves behind is never looked at again.
  for (const [path, level] of [...rows].sort((a, b) => b[0].length - a[0].length)) {
    const lifted = moved.filter((f) => within(f.tree, path) && rank(f.level) < rank(level));
    if (!lifted.length) continue;
    const least = lifted.reduce<TreeLevel | null>((a, f) => (rank(f.level) < rank(a) ? f.level : a), level);
    if (least) rows.set(path, least);
    else rows.delete(path);
    for (const at of cover(path, [...input.held, ...input.fixed], lifted.map((f) => f.tree))) if (rank(levelAt(rows, at)) < rank(level)) rows.set(at, level);
  }
}

/** Give each moved file the level it had, on its own folders only. */
function widen(input: AccessInput, rows: Map<string, TreeLevel>, moved: ReadonlyArray<{ tree: string; level: TreeLevel | null }>, shares: readonly TreeRow[]): void {
  // A share first: it goes to the folder a person shared.
  for (const share of [...shares].sort((a, b) => a.path.length - b.path.length)) {
    const top = input.treeOf(share.path);
    if (top) lift(input, rows, moved, top, share.level);
  }
  for (const level of ['manage', 'write', 'read', 'list'] as const) lift(input, rows, moved, input.root, level);
}

function lift(input: AccessInput, rows: Map<string, TreeLevel>, moved: ReadonlyArray<{ tree: string; level: TreeLevel | null }>, top: string, level: TreeLevel): void {
  const want = moved.filter((f) => rank(f.level) >= rank(level) && rank(levelAt(rows, f.tree)) < rank(level)).map((f) => f.tree);
  if (!want.length) return;
  const avoid = [
    ...moved.filter((f) => rank(f.level) < rank(level)).map((f) => f.tree),
    ...[...input.held, ...input.fixed].filter((tree) => rank(levelAt(rows, tree)) < rank(level)),
  ];
  for (const at of cover(top, want, avoid, top === input.root)) rows.set(at, level);
}

function sameRows(a: ReadonlyMap<string, TreeLevel>, b: ReadonlyMap<string, TreeLevel>): boolean {
  return a.size === b.size && [...a].every(([path, level]) => b.get(path) === level);
}

export interface AccessChange {
  audience: string;
  path: string;
  before: TreeLevel | null;
  after: TreeLevel | null;
}

/** Each file whose level would change for an audience: the proof of a plan, and empty when it holds. */
export function accessChanges(input: AccessInput, plan: AccessPlan): AccessChange[] {
  const had = hadOn(input);
  const before = new Map<string, Map<string, TreeLevel>>();
  for (const row of input.rows) put(before, row);
  const none = new Map<string, TreeLevel>();
  const out: AccessChange[] = [];
  for (const audience of new Set([...before.keys(), ...plan.after.keys(), ...input.base.keys(), ...input.shares.map((s) => s.audience)])) {
    const old = before.get(audience) ?? none;
    const next = plan.after.get(audience) ?? old;
    const check = (path: string, was: TreeLevel | null) => {
      const now = levelAt(next, path);
      if (rank(now) !== rank(was)) out.push({ audience, path, before: was, after: now });
    };
    for (const file of input.moved) check(file.tree, had(audience, file));
    for (const path of input.held) check(path, levelAt(old, path));
  }
  return out;
}
