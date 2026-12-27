/**
 * Which refs may a given principal move? — the git proxy's ref-level authority.
 *
 * Until this module existed, git authorization was one boolean for the whole
 * repository: `git-receive-pack` ⇒ "write", and the request body streamed to the
 * upstream unread. Any token that could push at all could push anything — a
 * session agent could commit straight onto `main`, force-rewind it, or delete
 * another session's branch, and the only thing standing in the way was a
 * sentence in a prompt telling the agent not to. Verified on dev 2026-08-31: a
 * sandbox token force-rewound `main` to its root commit through the proxy.
 *
 * Authority has TWO layers, and the split is the whole design.
 *
 * LAYER 1 — STRUCTURAL. Not expressible as a permission, not grantable by any
 * role, grant, or manifest:
 *
 *   - A session credential addresses exactly ONE branch: its own. That is the
 *     credential's IDENTITY, the same way a sandbox token addresses exactly one
 *     project — nobody would model that as a grantable permission either. It
 *     must also hold on an UNGOVERNED project, where the agent grant is null;
 *     the grant system reads null as "no restriction" (agent-scope.ts), so a
 *     binding expressed as a grant would evaporate on exactly the projects that
 *     never opted into governance.
 *   - The default branch is never deletable, by anyone, including `internal`.
 *     A floor, not a knob.
 *
 * LAYER 2 — GRANTABLE SCOPES. Everything above the binding is an ordinary
 * capability leaf (`GitRefScope`), held through a project role or listed in an
 * agent's `kortix_permissions`. A denial names the leaf that would permit it and the
 * CALLER resolves it, so a project that deliberately wants an agent pushing
 * beyond its own branch says so in `kortix.yaml`, reviewed and merged, visible
 * in `kortix grants ls` — instead of it being the silent default it used to be.
 *
 * Defaults per principal, before any scope is consulted:
 *
 *   session  → its own branch. That is the entire git surface a session needs:
 *              the daemon pushes `HEAD:refs/heads/<branch>` and nothing else,
 *              and work reaches any other ref through a change request a human
 *              merges. Widened by `project.gitops.ref.any` / `.ref.delete`.
 *   monitor  → nothing. Monitor boxes clone at default-branch HEAD and never
 *              push; there is no principal behind one to hold a scope.
 *   user     → any ref they may PUSH; deletion is asked of their project role.
 *              `kortix ship` on `main` is a shipped, advertised flow, but
 *              `project.gitops.push` authorizes a push, not every destructive
 *              shape of one: a deletion is not recoverable from the client
 *              that issued it and the branch is frequently someone else's.
 *              `manager` is seeded with `.ref.delete`, so a manager is
 *              unaffected; a plain member with push rights is refused. A push
 *              to the default branch asks the reads of the capability events
 *              (`CAPABILITY_EVENTS`) of their project role: every built-in
 *              role with push holds them.
 *   internal → unconstrained above the floor. Server-side writers
 *              (change-request merge, dashboard config commits) do not traverse
 *              this proxy at all; the variant exists so that "who may move a
 *              ref" has exactly one answer in the codebase rather than four.
 *
 * DELIBERATELY NOT HERE: rejecting a non-fast-forward (force) push. Whether an
 * update is a fast-forward is a question about commit ancestry, and the new
 * commits live in the pack that has not been uploaded yet — the proxy would
 * have to receive and index the pack, i.e. become a git server, to answer it.
 * That check belongs on the upstream, which already has the objects: a GitHub
 * ruleset blocking force-pushes and deletions on the default branch. Such a
 * ruleset does NOT block the change-request merge path, because that path
 * pushes an ordinary fast-forward or merge commit. See the PR description.
 */
import { CAPABILITY_EVENTS, MANIFEST_WRITE_ACTIONS } from '../projects/change-request-policy';
import { isDelete, MAX_REASON_CHARS, type RefUpdate } from './receive-pack';

/**
 * Who is pushing. Minted by `authorizeGitProxy`, which is the only place that
 * knows which class of credential authenticated the request — before this type
 * existed it collapsed that knowledge into `{ ok: true }` and threw the rest
 * away, which is why no ref rule could be written.
 */
export type GitPrincipal =
  /** A session's sandbox token, or an account token scoped to that session. */
  | {
      kind: 'session';
      sessionId: string;
      branch: string;
      /** Identity and credential used for the IAM ceiling on wider ref access. */
      userId?: string | null;
      tokenId?: string | null;
    }
  /**
   * A human credential: account API key, CLI PAT, dashboard. `tokenId` is
   * threaded so the agent-grant fold fires when a ref scope is resolved — a
   * bare authorize() would silently skip it, the same trap `authorizeGitProxy`
   * documents on its own capability check. Null on an account API key, which
   * carries no user identity.
   */
  | { kind: 'user'; userId: string | null; tokenId?: string | null }
  /** Server-side Kortix machinery. Never reaches the proxy today. */
  | { kind: 'internal' };

export interface RefPolicyContext {
  /** The project's default branch, e.g. `main`. */
  defaultBranch: string;
}

/** One refused ref update, carrying the reason git will print to the user. */
export interface RefDenial {
  ref: string;
  reason: string;
  /**
   * Every capability leaf that would have to be held for this update, when a
   * set of them exists. Deleting ANOTHER ref needs both `.ref.any` (to touch a
   * ref outside your lane) and `.ref.delete` (to remove one) — a single leaf
   * could not express that, and reading it as "either" would let `.ref.any`
   * alone authorize a deletion.
   *
   * `undefined` means STRUCTURAL: no grant, role, or manifest can allow it.
   * The session -> own-branch binding and the default branch's undeletability
   * are structural on purpose — the first is the credential's identity rather
   * than a permission, and the second is a floor.
   *
   * Resolving these is deliberately the CALLER's job and happens only when a
   * denial exists, so the common paths (a session pushing its own branch, a
   * person pushing any branch but the default one) pay no authorization round
   * trip at all.
   */
  requires?: GitRefScope[];
}

/** Capability leaves that widen ref authority. Mirrors PROJECT_ACTIONS. */
export type GitRefScope =
  | 'project.gitops.ref.any'
  | 'project.gitops.ref.delete'
  | (typeof MANIFEST_WRITE_ACTIONS)[number];

const HEADS_PREFIX = 'refs/heads/';

/**
 * Evaluate every ref update in one push. Returns a denial per refused ref;
 * an empty array means the whole push is allowed.
 *
 * A push is all-or-nothing at the call site: if ANY ref is denied the proxy
 * refuses the request outright rather than forwarding a subset, because the
 * pack is a single stream and splitting it is not possible.
 */
export function evaluateRefUpdates(
  principal: GitPrincipal,
  ctx: RefPolicyContext,
  updates: RefUpdate[],
): RefDenial[] {
  const denials: RefDenial[] = [];
  for (const update of updates) {
    const denial = denyFor(principal, ctx, update);
    if (denial) denials.push({ ref: update.ref, ...denial });
  }
  return denials;
}

type DenialBody = { reason: string; requires?: GitRefScope[] };

function denyFor(
  principal: GitPrincipal,
  ctx: RefPolicyContext,
  update: RefUpdate,
): DenialBody | null {
  // STRUCTURAL FLOOR, checked before anything a scope can widen: the default
  // branch is never deletable, by anyone. `project.gitops.ref.delete` widens
  // deletion of ordinary refs, never this one.
  if (isDelete(update) && update.ref === `${HEADS_PREFIX}${ctx.defaultBranch}`) {
    return { reason: `${ctx.defaultBranch} is the default branch and cannot be deleted` };
  }

  switch (principal.kind) {
    case 'internal':
      return null;

    case 'session': {
      const own = `${HEADS_PREFIX}${principal.branch}`;
      const outsideLane = update.ref !== own;
      const requires: GitRefScope[] = [];
      if (outsideLane) requires.push('project.gitops.ref.any');
      if (isDelete(update)) requires.push('project.gitops.ref.delete');
      // A push to the default branch skips the change-request merge, and with
      // it the manifest check there. It needs every permission that check could
      // ask for, so it cannot land a config change its pusher could not merge
      // (`MANIFEST_SECTION_ACTIONS`). An agent names them in its grant.
      if (update.ref === `${HEADS_PREFIX}${ctx.defaultBranch}`) requires.push(...MANIFEST_WRITE_ACTIONS);
      if (requires.length === 0) return null;
      const toDefault = !isDelete(update) && update.ref === `${HEADS_PREFIX}${ctx.defaultBranch}`;
      return {
        reason: toDefault
          ? `pushing ${ctx.defaultBranch} skips change-request review and needs every kortix.yaml write permission; ` +
            `push your own branch (${principal.branch}) and open a change request`
          : outsideLane
            ? `a session may only push its own branch (${principal.branch}); ` +
              'commit there and open a change request to land this elsewhere'
            : // The session branch is the head of any change request opened from
              // this session; deleting it strands the CR with an unresolvable head.
              'a session may not delete its own branch',
        requires,
      };
    }

    case 'user': {
      // Deletion is stated as a requirement for every principal so the policy
      // asks one question rather than branching on who is asking. For a person
      // ref-scopes.ts resolves it against their project role.
      if (isDelete(update)) {
        return {
          reason: `deleting ${update.ref} requires git ref-delete authority`,
          requires: ['project.gitops.ref.delete'],
        };
      }
      // A push to the default branch lands kortix.yaml with no merge gate, and
      // a trigger in it can hear the capability events (`CAPABILITY_EVENTS`):
      // change-request merges and failed runs. It needs their reads, as the
      // merge gate asks them of such a trigger. A custom role grants exactly
      // the actions it lists, so `project.gitops.push` does not imply them;
      // the Manager holds both. The pack cannot be read here, so every push to
      // the default branch asks them, resolved against the person's role as a
      // deletion is (ref-scopes.ts).
      if (update.ref === `${HEADS_PREFIX}${ctx.defaultBranch}`) {
        const reads = Object.values(CAPABILITY_EVENTS);
        return {
          reason: `pushing ${ctx.defaultBranch} needs ${reads.join(' and ')}: a kortix.yaml trigger on it can hear change-request merges and failed runs`,
          requires: [...reads],
        };
      }
      return null;
    }
  }
}

/**
 * Short, stable label for logs and audit rows. Never includes the branch name,
 * which can carry user content.
 */
export function principalLabel(principal: GitPrincipal): string {
  switch (principal.kind) {
    case 'session':
      return `session:${principal.sessionId}`;
    case 'user':
      return principal.userId ? `user:${principal.userId}` : 'user';
    case 'internal':
      return 'internal';
  }
}

// ── one ref named twice ────────────────────────────────────────────────────────

/**
 * A push that names one ref in two commands is refused whole: every command
 * gets the reason. A git client never sends one, and an upstream that applies
 * the commands one by one would land both, past every check keyed by ref
 * name. None for a push that names each ref once.
 */
export function duplicateRefDenials(updates: readonly RefUpdate[]): RefDenial[] {
  const seen = new Set<string>();
  const twice = updates.find((u) => (seen.has(u.ref) ? true : (seen.add(u.ref), false)));
  if (!twice) return [];
  const reason = `this push names ${twice.ref} more than once; push each ref once`;
  return updates.map((u) => ({ ref: u.ref, reason }));
}

// ── config changes on a workspace served from its config volume ──────────────

/** The code every refusal of a config push to a served workspace starts with. */
const SERVED = 'served_from_config_volume';
/** The command that changes the config of a served workspace. */
const CONFIG_PUSH = '"kortix config push"';
/** At most this many refused paths are named in one reason. */
const MAX_NAMED_PATHS = 5;

/**
 * `head (refused: a, b, ...)`, naming as many of `paths` (at most
 * MAX_NAMED_PATHS) as fit the reason git shows (MAX_REASON_CHARS, ASCII:
 * git drops any other character).
 */
function namingPaths(head: string, paths: readonly string[]): string {
  let named = '';
  let count = 0;
  for (const path of paths.slice(0, MAX_NAMED_PATHS)) {
    const next = count === 0 ? path : `${named}, ${path}`;
    const rest = count + 1 < paths.length ? ', ...' : '';
    if (`${head} (refused: ${next}${rest})`.length > MAX_REASON_CHARS) break;
    named = next;
    count += 1;
  }
  if (count === 0) return `${head} (refused: ${paths.length} files)`.slice(0, MAX_REASON_CHARS);
  return `${head} (refused: ${named}${count < paths.length ? ', ...' : ''})`;
}

/**
 * What the push gate read from a push to a workspace served from its config
 * volume: the config paths each ref changes (ref name to paths, refused ones
 * only), or why it did not read them.
 */
export type ServedConfigPushCheck =
  | { kind: 'paths'; refused: ReadonlyMap<string, readonly string[]> }
  | { kind: 'too-large'; maxBytes: number }
  | { kind: 'unreadable' }
  | { kind: 'too-many-refs'; max: number };

/**
 * The denials of a push to a workspace served from its config volume. Its
 * config lives on the volume, so a push that changes a config path on ANY
 * ref is refused, and the reason names `kortix config push`. One refused
 * ref refuses the whole push: the pack is one stream and no ref moves.
 *
 * The default branch is the guard; other refs are best effort. A push the
 * gate could not check (over the bytes or the refs it reads, unreadable,
 * timed out) is refused only when it moves the default branch, with a
 * reason that says so and what to do. Otherwise it is forwarded unchecked:
 * the merge and the revert refuse a served config write to the default
 * branch on their own. On a ref other than the default branch the reason
 * also says to rebase onto the current default branch: refused files that
 * are not the pusher's change came from an older default branch.
 */
export function servedConfigPushDenials(
  updates: readonly RefUpdate[],
  check: ServedConfigPushCheck,
  ctx: RefPolicyContext,
): RefDenial[] {
  const main = ctx.defaultBranch;
  const defaultRef = `refs/heads/${main}`;
  if (check.kind !== 'paths') {
    if (!updates.some((u) => u.ref === defaultRef && !isDelete(u))) return [];
    const reason =
      check.kind === 'too-large'
        ? `${SERVED}: this push moves ${main} and is over the ${Math.floor(check.maxBytes / (1024 * 1024))} MiB the proxy checks for config changes; push the large files to another branch and merge them with a change request`
        : check.kind === 'too-many-refs'
          ? `${SERVED}: this push moves ${main} with more than ${check.max} refs, more than the proxy checks for config changes; push ${main} on its own`
          : `${SERVED}: the proxy could not check this push of ${main} for config changes; push again, push it in smaller parts, or merge it from another branch with a change request`;
    return updates.map((u) => ({ ref: u.ref, reason }));
  }
  const refusedRefs = updates.filter((u) => (check.refused.get(u.ref)?.length ?? 0) > 0);
  if (refusedRefs.length === 0) return [];
  return updates.map((u) => {
    const paths = check.refused.get(u.ref) ?? [];
    if (paths.length === 0) return { ref: u.ref, reason: 'not pushed: another ref of this push was refused' };
    const head =
      u.ref === defaultRef
        ? `${SERVED}: config is on the config volume; change it with ${CONFIG_PUSH}`
        : `${SERVED}: config is on the config volume; use ${CONFIG_PUSH}, or rebase onto the current ${main} if not your change`;
    return { ref: u.ref, reason: namingPaths(head, paths) };
  });
}

/** The denials of a push to a default branch that nobody reads (projects/lib/config-volume-head.ts `defaultBranchUnread`). */
export function unreadDefaultBranchDenials(updates: readonly RefUpdate[], ctx: RefPolicyContext): RefDenial[] {
  const main = ctx.defaultBranch;
  const reason = `default_branch_not_read: this workspace keeps its files in Kortix and GitHub sync is off, so nobody would get this change; turn on GitHub sync, or change the file in Kortix`;
  return updates.map((u) => ({ ref: u.ref, reason: u.ref === `refs/heads/${main}` && !isDelete(u) ? reason : `not pushed: ${main} was refused` }));
}
