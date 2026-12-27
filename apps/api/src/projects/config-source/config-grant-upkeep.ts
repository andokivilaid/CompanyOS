/**
 * The config grants a saved change keeps in line, with `path_access` on
 * (Drive-style Access Plan A2.3, AD19, AD27, trap T16). Runs after a config
 * volume version is saved (`afterSave`, apply-change.ts), inside the
 * project's config grant lock. Grants stand on level tree paths
 * (iam/path-access.ts `levelTreePath`), so every path below is one.
 *
 * - A new agent file `agents/<Y>.yaml`: its creator gets manage on
 *   `/Config/agents/<Y>.yaml` (`source = 'system'`; for a merged suggestion the
 *   merger, who saves it), and agent Y gets read on its own file (AD19). On
 *   a seeded workspace Y also gets the read-only seed rule once
 *   ({@link SEED_NEW_AGENTS_READ_ONLY}, AD27).
 * - A path the change adds held no file at its base: a grant still on it is
 *   a leftover of an earlier file there, and goes first (T16).
 * - A removed path: the config grants on it and below it go, and so do the
 *   grants on each folder above it that the new version no longer holds (a
 *   skill folder whose last file went; {@link clearedTreePaths}); a removed
 *   agent's own grants go with it (its service account's, anywhere). A name
 *   used again later starts with nothing (T16): a new agent's service
 *   account (the name's, kept for it) loses every config grant it still
 *   holds before AD19 and AD27 run. With the flag off (a seeded workspace),
 *   a removal takes no grant of anyone else: only the removed agent's own go
 *   (G2), and the switch to on prunes the grants that name no file.
 * - An agent renamed (one agent file removed and one added in the change,
 *   the old agent declared before only, the new one after only): a creation
 *   of the new name and a transfer of the old one's grants. A moved grant is
 *   one its writer makes, so only the grants on a path the writer may share
 *   move (AD18: manage there, or a workspace owner or admin): those on its
 *   file to the new file, the old agent's own to the new agent. Every other
 *   grant of the old agent goes; another principal's on the old file goes
 *   with the flag on and stays with it off (G2). The new agent's service
 *   account first loses every config grant it still holds (T16), and AD19
 *   runs for it as for a new agent; AD27 does not.
 * - The folders of Files shared with an agent follow its name too, with the
 *   flag on (drives/agent-shares.ts): a deleted agent's shares end, a new
 *   agent starts with none, and a renamed one keeps them when its writer is
 *   an owner or admin, who may share every folder (AD18).
 * - Roles (AD86), with the flag on: a new agent starts as `member`, its
 *   name's earlier roles gone, and a renamed agent keeps its roles
 *   (iam/agent-default-role.ts).
 * - A stored general access row (A2.12, AD40: everyone in the workspace, or
 *   a role's holders) stands on its path as a grant does, and goes when and
 *   as a grant there goes: on a removed path with the flag on, on a path the
 *   change adds that held no file (T16), and with the old file of a rename
 *   unless it moves to the new file. A top folder's row never goes: the
 *   top folders are never cleared.
 *
 * A change GitHub sync brings in ends no share of anyone else (`keepsShares`):
 * a push deletes the file, and who has access to its path is decided in Kortix.
 *
 * Runs while `path_access` is on, and on a seeded workspace while it is off
 * (apply-change.ts `pathAccessState`): the grants stay in line for the day
 * the flag is on again. A failure is logged by the caller and never undoes
 * the save; the next switch to on deletes what it left behind
 * (projects/path-access-seed.ts `pruneStaleConfigGrants`).
 */
import type { AgentGrantMap } from '../../iam/agent-grant-map';
import {
  agentSeedGrants,
  configRestTrees,
  CONFIG_TREE,
  type ConfigGeneralPrincipalType,
  type ConfigGrantRow,
  configGrantsOf,
  type GeneralAccessRow,
  type GeneralListRow,
  levelTreeSources,
  listConfigGrants,
  listConfigRows,
  ownLevelTreePath,
  pathLevelAtLeast,
  removeConfigGrant,
  setConfigGrant,
  treePath,
  withConfigGrantLock,
} from '../../iam/path-access';
import { activeAgentServiceAccountId, ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { agentHoldsRole, moveAgentRoles, startNewAgentRole } from '../../iam/agent-default-role';
import { type FolderPrincipalType, pathWithinFolder } from '../../drives/folders';
import { agentFilesFolder } from '../agent-files';
import type { ProjectRow } from '../lib/serializers';

/**
 * Decision AD27 (decided 2026-12-11: the recommended answer): a new agent on a seeded
 * workspace also gets the seed rule once, capped at read, so it reads what
 * the agents seeded at the switch read (`/Config/agents`, and `/Config/skills` and
 * `/Config` when its list reads files). Off: it reads only its own file
 * (AD19) until someone shares more.
 */
export const SEED_NEW_AGENTS_READ_ONLY = true;

/** The principal a new agent file's manage grant goes to: the person, or the agent's (or service account's) identity. */
export type ConfigCreator = { type: Extract<FolderPrincipalType, 'user' | 'agent'>; id: string };

export interface ConfigGrantUpkeepInput {
  project: Pick<ProjectRow, 'accountId' | 'projectId' | 'metadata'>;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The paths the change wrote that held no file at its base, and the paths it removed. */
  added: readonly string[];
  removed: readonly string[];
  /** Whether the saved version holds a file or a folder at a config path. */
  exists: (path: string) => Promise<boolean>;
  /** The names of the entries at the top of the saved version (config-volume `listConfigTopEntries`): a new agent's seed gives the rest of the config its level there (AD81). */
  topEntries: () => Promise<string[]>;
  /** The agents declared at the base and in the saved version. */
  grantsBefore: AgentGrantMap;
  grantsAfter: AgentGrantMap;
  /** Who saved it; null for Kortix itself and for a session that acts as its person (My Kortix). */
  creator: ConfigCreator | null;
  /** The workspace is seeded (`path_access_seed`). */
  seeded: boolean;
  /** `path_access` is on. Off (a seeded workspace): a removal takes no grant of anyone but the removed agent (G2). */
  on: boolean;
  /**
   * The change came from a push (GitHub sync): it names nobody who may end a share (AD37), so a removed path keeps
   * every grant but the removed agent's own, and they hold again when a push brings the path back.
   */
  keepsShares?: boolean;
  /**
   * The tree paths of `trees` the writer may share (AD18; config-share.ts
   * `shareableTrees`): a renamed agent's grants move only there. Null: Kortix
   * itself saved the change, and every grant moves.
   */
  mayShare: ((trees: readonly string[]) => Promise<ReadonlySet<string>>) | null;
  /** Whether the writer shares every Files folder (an owner or admin, AD18): a renamed agent then keeps its folders. Null: Kortix itself. */
  sharesAllFiles: (() => Promise<boolean>) | null;
  /**
   * Whether the base declares the agent `name`, enabled or disabled. A name it
   * declares is no new agent, and no rename target: its roles stay (AD86).
   * `grantsBefore` holds only the enabled agents. False when the base does
   * not confirm the name (fail closed): a base that does not compile
   * confirms only what its root text declares.
   */
  declaredBefore: (name: string) => boolean;
  /**
   * Whether the writer may change every role the given agent identities hold
   * (iam/assignments.ts `writerMayChangeRolesOf`): a renamed agent's roles
   * move only then. Null: Kortix itself, which may.
   */
  mayChangeRoles: ((serviceAccountIds: readonly string[]) => Promise<boolean>) | null;
}

const sourceOf = (g: { source: string }): 'manual' | 'system' | 'seed' => (g.source === 'seed' || g.source === 'system' ? g.source : 'manual');

/** The principal a general access row names in the grant store (AD40): the workspace (`project`, its id the project's) or a role. */
const generalPrincipal = (r: GeneralAccessRow | GeneralListRow, projectId: string): { type: ConfigGeneralPrincipalType; id: string } =>
  r.audience === 'workspace' ? { type: 'project', id: projectId } : { type: 'role', id: r.roleId! };

/** Keep the config grants in line with a saved change (module doc). */
export async function keepConfigGrantsInLine(input: ConfigGrantUpkeepInput): Promise<void> {
  const { project, root } = input;
  const folder = `${agentFilesFolder(root)}/`;
  const stemOf = (path: string): string | null => {
    if (!path.startsWith(folder)) return null;
    const name = path.slice(folder.length);
    return /^[^/]+\.ya?ml$/i.test(name) ? name.replace(/\.ya?ml$/i, '') : null;
  };
  const addedAgents = input.added.filter((p) => stemOf(p) !== null);
  const removedAgents = input.removed.filter((p) => stemOf(p) !== null);
  const rename =
    addedAgents.length === 1 && removedAgents.length === 1 && isRename(stemOf(removedAgents[0]!)!, stemOf(addedAgents[0]!)!, input)
      ? { from: removedAgents[0]!, to: addedAgents[0]!, fromTree: treePath(removedAgents[0]!, root), toTree: treePath(addedAgents[0]!, root) }
      : null;
  // A renamed file's grants move (below), never go with the removal.
  const gone = (await clearedTreePaths(input)).filter((tree) => tree !== rename?.fromTree);
  // T16: a path the change adds names no earlier grant (the exact path: a folder above it may hold files), unless another
  // config path of the same level tree path held a file already (beside a root in a folder, `skills/<s>` and `config/skills/<s>`).
  const added = new Set(input.added);
  const leftovers = new Set<string>();
  const endsShares = input.on && !input.keepsShares;
  for (const path of input.keepsShares ? [] : input.added) {
    const tree = ownLevelTreePath(path, root);
    if (tree === null || leftovers.has(tree)) continue;
    let heldBefore = false;
    for (const source of levelTreeSources(tree, root)) {
      if (!added.has(source) && (await input.exists(source))) {
        heldBefore = true;
        break;
      }
    }
    if (!heldBefore) leftovers.add(tree);
  }
  // Service accounts made outside the lock: one row each, idempotent.
  const goneAgents = removedAgents.map((p) => stemOf(p)!).filter((name) => !input.grantsAfter.has(name) && (!rename || name !== stemOf(rename.from)));
  const ids = (agentName: string) => ({ accountId: project.accountId, projectId: project.projectId, agentName });
  const goneAccounts = (await Promise.all(goneAgents.map((name) => activeAgentServiceAccountId(ids(name))))).filter((id): id is string => id !== null);
  const renamed = rename
    ? { from: await activeAgentServiceAccountId(ids(stemOf(rename.from)!)), to: await ensureAgentServiceAccount(ids(stemOf(rename.to)!)) }
    : null;
  // The rename's transfer: the paths its writer may share, asked before the lock. A grant made in between is not asked: it goes.
  let movable: ReadonlySet<string> | 'all' = 'all';
  if (rename && renamed && input.mayShare) {
    const own = renamed.from && renamed.from !== renamed.to ? await configGrantsOf(project.projectId, { principals: [renamed.from] }) : [];
    movable = await input.mayShare([rename.fromTree, ...own.map((g) => g.path)]);
  }
  const moves = (path: string) => movable === 'all' || movable.has(path);
  const fresh = await Promise.all(
    addedAgents.map(async (path) => {
      const name = stemOf(path)!;
      const grant = input.grantsAfter.get(name) ?? null;
      // A new agent: declared after and not before. An agent that only moved into its own file keeps its grants.
      const created = grant !== null && !input.grantsBefore.has(name);
      const renamedTo = path === rename?.to;
      return { name, tree: treePath(path, root), grant, created, renamedTo, serviceAccountId: renamedTo ? renamed!.to : grant ? await ensureAgentServiceAccount(ids(name)) : null };
    }),
  );
  // AD86, with the flag on: a new agent starts as member (before its seed, which its role caps), and a renamed one keeps
  // its role. With it off, roles stay as they are: a new agent holds none, which reads as `agent-default`.
  // A name the base declares (a disabled agent too) is no new agent and no rename target: its roles stay. A role row
  // changes only for a writer who may change it (`mayChangeRoles`, the authority IAM asks to assign each one). A rename
  // moves roles when the old identity holds one (`agentHoldsRole`) and the writer may change those of both identities;
  // else the new name starts as a new agent. A new agent's identity drops an earlier agent's roles only for such a
  // writer, else it keeps them and gets none added. An identity with no role row always starts as member: a narrower
  // reach than no row.
  if (input.on) {
    const mayChange = async (accounts: ReadonlyArray<string | null>) => {
      const held = accounts.filter((id): id is string => id !== null);
      return !input.mayChangeRoles || (await input.mayChangeRoles(held));
    };
    const roleRename = renamed && rename && !input.declaredBefore(stemOf(rename.to)!) ? renamed : null;
    // Only a role moves: an old identity with none (or no identity) leaves the new name to start as member.
    const movesRoles =
      roleRename !== null &&
      roleRename.from !== null &&
      (await agentHoldsRole(project.accountId, roleRename.from)) &&
      (await mayChange([roleRename.from, roleRename.to]));
    for (const f of fresh) {
      const startsNew = f.renamedTo ? roleRename !== null && !movesRoles : f.created && !input.declaredBefore(f.name);
      if (startsNew && f.serviceAccountId && (await mayChange([f.serviceAccountId]))) {
        await startNewAgentRole({ ...ids(f.name), serviceAccountId: f.serviceAccountId });
      }
    }
    if (roleRename && movesRoles) await moveAgentRoles({ accountId: project.accountId, projectId: project.projectId, from: roleRename.from, to: roleRename.to });
  }
  const seedLevels =
    SEED_NEW_AGENTS_READ_ONLY && input.seeded
      ? await Promise.all(
          fresh.map(async (f) =>
            !f.renamedTo && f.grant && f.serviceAccountId ? (await import('../path-access-seed')).agentSeedLevelsOf(project, f.grant, f.serviceAccountId) : null,
          ),
        )
      : fresh.map(() => null);

  // The rest of the config, entry by entry, for a new agent's seed (AD81): listed only when one is seeded.
  const restTrees = seedLevels.some((l) => l !== null) ? configRestTrees(root, await input.topEntries()) : [];
  await withConfigGrantLock(project.projectId, async () => {
    const set = (
      path: string,
      principal: { type: FolderPrincipalType | ConfigGeneralPrincipalType; id: string },
      level: 'list' | 'read' | 'write' | 'manage',
      source: 'manual' | 'system' | 'seed',
      grantedBy: string | null = null,
    ) =>
      setConfigGrant({ accountId: project.accountId, projectId: project.projectId, path, principal, level, source, grantedBy });
    const remove = (g: ConfigGrantRow) => removeConfigGrant(project.accountId, g.grantId);
    // T16: what the change removed takes its grants with it; with the flag off, only the removed agents' own (G2).
    for (const g of await configGrantsOf(project.projectId, { paths: endsShares ? gone : [], principals: goneAccounts })) await remove(g);
    const rows = await listConfigRows(project.projectId);
    for (const g of rows.grants.filter((g): g is ConfigGrantRow => !!g.grantId && !!g.source && leftovers.has(g.path))) await remove(g);
    // A general access row goes as a grant on its path goes (module doc): a leftover, or on a removed path with the flag on.
    // The area folders and the rest's fixed trees hold the seed's per-area levels (AD81): never stale.
    const tops = new Set<string>([...Object.values(CONFIG_TREE), ...configRestTrees(root)]);
    // A "Can list" row (AD82) is a general access row too: it goes and moves as they do.
    const generalRows = [...rows.general, ...rows.listed];
    const stale = (r: GeneralAccessRow | GeneralListRow) => !tops.has(r.path) && (leftovers.has(r.path) || (endsShares && gone.some((p) => pathWithinFolder(r.path, p))));
    for (const r of generalRows.filter(stale)) await removeConfigGrant(project.accountId, r.grantId);
    const general = generalRows.filter((r) => !stale(r));
    if (rename) {
      const { fromTree: from, toTree: to } = rename;
      // T16: the new name's service account (kept for the name) may still hold grants from an earlier use of it. The
      // renamed agent holds exactly what it moves: those go first, whatever their source.
      if (renamed && renamed.from !== renamed.to) {
        for (const g of await configGrantsOf(project.projectId, { principals: [renamed.to] })) await remove(g);
      }
      // The grants on its file: those the writer may share move to the new file. The old agent's own goes with it;
      // another principal's goes with the flag on, and stays with it off (G2).
      for (const g of await configGrantsOf(project.projectId, { paths: [from] })) {
        const own = g.principalType === 'agent' && g.principalId === renamed?.from;
        if (moves(g.path)) await set(`${to}${g.path.slice(from.length)}`, { type: g.principalType, id: g.principalId }, g.level, sourceOf(g));
        if (moves(g.path) || own || input.on) await remove(g);
      }
      // A general access row on its file: as another principal's grant there, it moves where the writer may share, and
      // goes with the flag on.
      for (const r of general.filter((r) => pathWithinFolder(r.path, from))) {
        if (moves(r.path)) await set(`${to}${r.path.slice(from.length)}`, generalPrincipal(r, project.projectId), r.level, sourceOf(r));
        if (moves(r.path) || input.on) await removeConfigGrant(project.accountId, r.grantId);
      }
      // Its own grants: those on a path the writer may share move to the new agent; the others go.
      if (renamed?.from && renamed.from !== renamed.to) {
        for (const g of await configGrantsOf(project.projectId, { principals: [renamed.from] })) {
          // A grant the move above made on the new file stands on a path the writer was asked for, as the old file.
          const asked = g.path.startsWith(to) ? `${from}${g.path.slice(to.length)}` : g.path;
          if (moves(asked)) await set(g.path, { type: 'agent', id: renamed.to }, g.level, sourceOf(g));
          await remove(g);
        }
      }
    }
    // T16: a new agent starts with nothing. Its name may have been used before, and the service account of the name
    // (kept for it) may still hold grants: a remove whose cleanup failed, or one made before the workspace was seeded.
    const created = fresh.flatMap((f) => (f.created && !f.renamedTo && f.serviceAccountId ? [f.serviceAccountId] : []));
    if (created.length > 0) for (const g of await configGrantsOf(project.projectId, { principals: created })) await remove(g);
    const held = await listConfigGrants(project.projectId);
    const holds = (principal: { type: FolderPrincipalType; id: string }, path: string, level: 'read' | 'manage') =>
      held.some((g) => g.principalType === principal.type && g.principalId === principal.id && g.path === path && pathLevelAtLeast(g.level, level));
    for (const [i, f] of fresh.entries()) {
      // AD19: the creator manages the new file; the agent reads its own file. A renamed agent keeps a level it moved.
      if (input.creator && input.creator.id !== f.serviceAccountId && !(f.renamedTo && holds(input.creator, f.tree, 'manage'))) {
        await set(f.tree, input.creator, 'manage', 'system', input.creator.type === 'user' ? input.creator.id : null);
      }
      if (!f.serviceAccountId) continue;
      if (!(f.renamedTo && holds({ type: 'agent', id: f.serviceAccountId }, f.tree, 'read'))) await set(f.tree, { type: 'agent', id: f.serviceAccountId }, 'read', 'system');
      // AD27: the read-only seed rule, where no other row holds the (agent, path).
      const levels = seedLevels[i];
      if (!levels) continue;
      for (const row of agentSeedGrants(levels, f.tree, restTrees, true)) {
        if (row.path === f.tree) continue;
        if (held.some((g) => g.principalType === 'agent' && g.principalId === f.serviceAccountId && g.path === row.path)) continue;
        await set(row.path, { type: 'agent', id: f.serviceAccountId }, row.level, 'seed');
      }
    }
  });
  // The same for the folders of Files shared with these agents (T16). Flag off: they stay with the name, as before.
  if (!input.on) return;
  const cleared = [...goneAccounts, ...fresh.flatMap((f) => (f.created && !f.renamedTo && f.serviceAccountId ? [f.serviceAccountId] : []))];
  if (cleared.length === 0 && !renamed) return;
  // Loaded on use: the config store modules must not load with the drive service.
  const { followAgentNames } = await import('../../drives/agent-shares');
  await followAgentNames({
    projectId: project.projectId,
    cleared,
    renamed: renamed ? { ...renamed, moves: input.sharesAllFiles ? await input.sharesAllFiles() : true } : null,
  });
}

/** One agent file out and one in, the old agent declared before only, the new one after only. */
function isRename(from: string, to: string, input: Pick<ConfigGrantUpkeepInput, 'grantsBefore' | 'grantsAfter'>): boolean {
  return from !== to && input.grantsBefore.has(from) && !input.grantsAfter.has(from) && input.grantsAfter.has(to) && !input.grantsBefore.has(to);
}

/**
 * The tree paths whose grants a change's removes clear, at the level tree
 * paths grants stand on ({@link ownLevelTreePath}): each removed path, and
 * each folder above one, once no config path of it holds a file
 * ({@link levelTreeSources}: beside a root in a folder the repository root's
 * `skills/<s>` and `config/skills/<s>` are both `/Config/skills/<s>`, so removing
 * one of them clears nothing while the other stays). A path whose level is
 * another file's (an agent's prompt) clears nothing. The top folders
 * (`/Config/agents`, `/Config/skills`, `/Config`) stay: removing the last skill clears no
 * `/Config/skills` grant. `exists` answers for the version the change makes; a
 * removed path is absent there and is never asked. `wanted`: only these tree
 * paths are asked (a folder another tree path is not wanted for is never
 * checked), for the write decision's AD37 check (apply-change.ts), which runs
 * before the save.
 */
export async function clearedTreePaths(
  input: Pick<ConfigGrantUpkeepInput, 'removed' | 'root' | 'exists'>,
  wanted: (tree: string) => boolean = () => true,
): Promise<string[]> {
  const tops = new Set<string>(Object.values(CONFIG_TREE));
  const removed = new Set(input.removed);
  const candidates = new Set<string>();
  for (const path of input.removed) {
    for (let at = path.length; at > 0; at = path.lastIndexOf('/', at - 1)) {
      const tree = ownLevelTreePath(path.slice(0, at), input.root);
      if (tree !== null && !tops.has(tree)) candidates.add(tree);
    }
  }
  const out: string[] = [];
  for (const tree of candidates) {
    if (!wanted(tree)) continue;
    let held = false;
    for (const source of levelTreeSources(tree, input.root)) {
      if (!removed.has(source) && (await input.exists(source))) {
        held = true;
        break;
      }
    }
    if (!held) out.push(tree);
  }
  return out;
}
