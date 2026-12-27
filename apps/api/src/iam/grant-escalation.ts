/**
 * The grant comparison behind non-escalation (`agent-grant-ceiling.ts`): what a
 * written grant adds, and the first item a writer gives that it does not hold.
 * No request, no Hono context: the Git proxy and the drive service read it
 * without the HTTP layer.
 */
import { canonicalizeGrantActions, LIST_EXEMPT_ACTIONS } from './agent-scope';
import type { AgentGrant } from '@kortix/db';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { AgentGrantMap } from './agent-grant-map';
import { isAdministration } from './kortix-rules';

/**
 * `policy_sets` is not a list of things held: rule sets are not ordered by
 * privilege, so an agent never changes any agent's `policy_sets` (add,
 * change, remove), its own included: a person picks the rules an agent runs
 * under, as a person edits the rules themselves (they always ask). Otherwise
 * an agent could move itself onto a looser set, such as one a person made
 * for a coordinator. An agent's own set written inline keeps its name
 * (`@<agent>`), so its content counts too (`AgentGrant.policyDigests`): an
 * edit of one of its rules, its description or the agent's `accounts` is a
 * set change (PR2a, A1.6).
 *
 * `governance`: the write leaves a governed manifest ungoverned, so every
 * agent runs with no grant (`agent-grant-ceiling.ts`); `item` is `agents`.
 *
 * The `default` session is the target `default` (no agent is ever named so).
 */
export type GrantDimension = 'permissions' | 'connectors' | 'secrets' | 'apps' | 'policy_sets' | 'governance';
export interface GrantEscalation {
  target: string;
  dimension: GrantDimension;
  item: string;
}
type Items = string[] | 'all';

type ListDimension = Exclude<GrantDimension, 'policy_sets' | 'governance'>;
const DIMENSIONS: ListDimension[] = ['permissions', 'connectors', 'secrets', 'apps'];
/** The IAM permission that may change `policy_sets` (see `GrantDimension`). Not an audit action. */
export const POLICY_SET_WRITE_PERMISSION = 'project.connector.write';
// Secret identifiers match case-insensitively (agentMayUseEnv), App slugs lowercase (agentMayOpenApp).
const KEY: Record<ListDimension, (item: string) => string> = {
  permissions: (s) => s,
  connectors: (s) => s,
  secrets: (s) => s.toUpperCase(),
  apps: (s) => s.toLowerCase(),
};

/** True for an action that asks a person under `all` and runs under a list: an administration write. A read runs under both. */
const listLoosens = (action: string): boolean => isAdministration(action) && !action.endsWith('.read');

function dimensionsOf(grant: AgentGrant | undefined): Record<ListDimension, Items> {
  if (!grant) return { permissions: [], connectors: [], secrets: [], apps: [] };
  // An omitted `env` is `all` and an omitted `apps` is none: the same reading
  // as agentMayUseEnv / agentMayOpenApp at use time.
  const raw = { permissions: canonicalizeGrantActions(grant)?.permissions ?? [], connectors: grant.connectors, secrets: grant.env ?? 'all', apps: grant.apps ?? [] };
  const out = {} as Record<ListDimension, Items>;
  for (const d of DIMENSIONS) out[d] = raw[d] === 'all' || raw[d].includes('*') ? 'all' : raw[d];
  return out;
}

/**
 * What `after` holds that `before` did not, per dimension (`all` when it
 * widens to all). From `all` to a list, the list's administration writes
 * count: `all` asks a person before each such write, a list runs it.
 */
export function grantAdditions(before: AgentGrant | undefined, after: AgentGrant): Record<ListDimension, Items> {
  const was = dimensionsOf(before);
  const now = dimensionsOf(after);
  const added = {} as Record<ListDimension, Items>;
  for (const d of DIMENSIONS) {
    const a = now[d];
    const b = was[d];
    if (a === 'all') added[d] = b === 'all' ? [] : 'all';
    else if (b === 'all') added[d] = d === 'permissions' ? a.filter(listLoosens) : [];
    else {
      const had = new Set(b.map(KEY[d]));
      added[d] = a.filter((item) => !had.has(KEY[d](item)));
    }
  }
  return added;
}

/** The `default` target: no agent is ever named so (`DEFAULT_AGENT_SENTINEL`). */
export const DEFAULT_TARGET = 'default';
/** The grant of a session with no restriction (an ungoverned agent, a `default` session with no `default_agent`). */
const UNRESTRICTED: AgentGrant = { agent: DEFAULT_TARGET, permissions: 'all', connectors: 'all', env: 'all', apps: 'all' };
/** A grant of nothing. */
const NOTHING: AgentGrant = { agent: DEFAULT_TARGET, permissions: [], connectors: [], env: [], apps: [] };

/**
 * The grants a `default` session runs with before and after a write, each
 * side read the stricter way, or null when neither side names an enabled
 * agent (nothing changes). After the write, no `default_agent` is no
 * restriction: removing it widens. Before it, no `default_agent` is nothing:
 * such a session authorizes as the person who launched it, and naming an
 * agent moves every one onto that agent's grant, so the writer holds all of
 * it.
 */
function defaultSessionGrants(governance: { before: AgentGrantMap['governance']; after: AgentGrantMap['governance'] }): [AgentGrant, AgentGrant] | null {
  if (governance.before.defaultGrant === null && governance.after.defaultGrant === null) return null;
  return [governance.before.defaultGrant ?? NOTHING, governance.after.defaultGrant ?? UNRESTRICTED];
}

/** The first item some agent's grant gains that the writer does not hold, or null. */
export async function findGrantEscalation(input: {
  writer: AgentGrant;
  writerMayPerform: (action: string) => Promise<boolean>;
  /** What a permissions grant of `all` confers. */
  allPermissions: Iterable<string>;
  before: Map<string, AgentGrant>;
  after: Map<string, AgentGrant>;
}): Promise<GrantEscalation | null> {
  const mine = dimensionsOf(input.writer);
  // What one target's grant gains from `was` to `now` that the writer does not hold.
  const gains = async (target: string, was: AgentGrant | undefined, now: AgentGrant): Promise<GrantEscalation | null> => {
    const added = grantAdditions(was, now);
    // An agent that holds `all` asks a person before an administration write: it
    // never lists one for itself, and never moves itself to a list, since every
    // list runs `project.write` without naming it. A person may do both.
    const ownList = target === input.writer.agent && mine.permissions === 'all' && added.permissions !== 'all';
    const movesToList = ownList && dimensionsOf(now).permissions !== 'all' && (!was || dimensionsOf(was).permissions === 'all');
    const unnamed = movesToList ? [...LIST_EXEMPT_ACTIONS].filter(listLoosens) : [];
    const actions = added.permissions === 'all' ? [...input.allPermissions] : [...added.permissions, ...unnamed];
    for (const action of actions) {
      if ((ownList && listLoosens(action)) || !(await input.writerMayPerform(action))) return { target, dimension: 'permissions', item: action };
    }
    for (const d of ['connectors', 'secrets', 'apps'] as const) {
      const held = mine[d];
      if (held === 'all') continue;
      if (added[d] === 'all') return { target, dimension: d, item: 'all' };
      const keys = new Set(held.map(KEY[d]));
      const missing = (added[d] as string[]).find((item) => !keys.has(KEY[d](item)));
      if (missing !== undefined) return { target, dimension: d, item: missing };
    }
    const changed = changedPolicySet(was, now);
    if (changed !== null) {
      return { target, dimension: 'policy_sets', item: changed };
    }
    return null;
  };
  const governance = input.before instanceof AgentGrantMap && input.after instanceof AgentGrantMap ? { before: input.before.governance, after: input.after.governance } : null;
  // Governed before, ungoverned after: every agent runs with no grant (a widening).
  if (governance?.before.governed && !governance.after.governed && !(await holdsEveryGrant(input.writer, input.writerMayPerform))) {
    return { target: [...input.before.keys()].sort()[0] ?? DEFAULT_TARGET, dimension: 'governance', item: 'agents' };
  }
  for (const [target, grant] of input.after) {
    const escalation = await gains(target, input.before.get(target), grant);
    if (escalation) return escalation;
  }
  // Removing an agent that runs under a set removes that set: without this,
  // delete-then-declare-again moves the agent onto the base rules.
  for (const [target, grant] of input.before) {
    if (input.after.has(target)) continue;
    const slug = [...Object.keys(grant.policySets ?? {}), ...Object.keys(grant.policyDigests ?? {})].sort()[0];
    if (slug !== undefined) {
      return { target, dimension: 'policy_sets', item: slug };
    }
  }
  // The `default` session: the grant of `default_agent` before and after (`defaultSessionGrants`).
  const defaults = governance ? defaultSessionGrants(governance) : null;
  if (defaults) return gains(DEFAULT_TARGET, ...defaults);
  return null;
}

/** A Kortix permission a write gives that its writer may not give ({@link findPermissionBeyond}). */
export interface PermissionBeyond {
  /** The agent, `default` (the `default` session), or, for `governance`, the first agent the manifest governed. */
  target: string;
  action: string;
  /** The write leaves a governed manifest ungoverned: every agent then runs with no grant. */
  governance: boolean;
}

/**
 * The first Kortix permission a write gives an agent, or the `default`
 * session, that `mayGive` refuses, or null. The rule for every writer that a
 * governed agent's ceiling ({@link findGrantEscalation}) does not bound: a
 * person, a session that acts for one. Kortix permissions only, read through
 * the same three widenings: each agent's grant, a governed manifest left
 * ungoverned (every agent then runs with no grant, so the writer must hold
 * `allPermissions`), and the grant a `default` session runs with (its
 * `default_agent` named, removed, or pointed at a wider agent). My Kortix
 * counts like any agent: turning it on gives its platform grant.
 */
export async function findPermissionBeyond(input: {
  mayGive: (action: string) => Promise<boolean>;
  /** What a permissions grant of `all` confers. */
  allPermissions: Iterable<string>;
  before: Map<string, AgentGrant>;
  after: Map<string, AgentGrant>;
}): Promise<PermissionBeyond | null> {
  const beyond = async (was: AgentGrant | undefined, now: AgentGrant): Promise<string | null> => {
    const added = grantAdditions(was, now).permissions;
    for (const action of added === 'all' ? [...input.allPermissions] : added) {
      if (!(await input.mayGive(action))) return action;
    }
    return null;
  };
  const governance = input.before instanceof AgentGrantMap && input.after instanceof AgentGrantMap ? { before: input.before.governance, after: input.after.governance } : null;
  if (governance?.before.governed && !governance.after.governed) {
    const action = await beyond(undefined, UNRESTRICTED);
    const first = [...input.before.keys()].sort()[0] ?? DEFAULT_TARGET;
    if (action !== null) return { target: first, action, governance: true };
  }
  for (const [target, grant] of input.after) {
    const action = await beyond(input.before.get(target), grant);
    if (action !== null) return { target, action, governance: false };
  }
  const defaults = governance ? defaultSessionGrants(governance) : null;
  if (defaults) {
    const action = await beyond(...defaults);
    if (action !== null) return { target: DEFAULT_TARGET, action, governance: false };
  }
  return null;
}

/**
 * The first connector slug whose policy set differs between two grants, or
 * null: its name, or the content of an inline set or `accounts` list
 * (`policyDigests`), compared by content, never by name alone.
 */
export function changedPolicySet(before: AgentGrant | undefined, after: AgentGrant): string | null {
  const was = before?.policySets ?? {};
  const now = after.policySets ?? {};
  const wasDigests = before?.policyDigests ?? {};
  const nowDigests = after.policyDigests ?? {};
  const slugs = new Set([...Object.keys(was), ...Object.keys(now), ...Object.keys(wasDigests), ...Object.keys(nowDigests)]);
  const at = (map: Record<string, string>, slug: string) => (Object.hasOwn(map, slug) ? map[slug] : undefined);
  for (const slug of [...slugs].sort()) {
    // Every entry counts, also one on a connector the agent does not hold now:
    // an un-grant keeps the entry, and it applies again on re-grant. Skipping
    // un-granted slugs let un-grant, drop the entry, re-grant reach the base rules.
    if (at(was, slug) !== at(now, slug) || at(wasDigests, slug) !== at(nowDigests, slug)) return slug;
  }
  return null;
}

/**
 * True when the writer holds everything a grant can confer, so nothing it
 * writes can exceed it. Used where the written grant cannot be read before it
 * lands (a push straight to the default branch).
 */
export async function holdsEveryGrant(
  writer: AgentGrant,
  writerMayPerform: (action: string) => Promise<boolean>,
): Promise<boolean> {
  // A writer bound by a policy set could push a commit that moves it off that
  // set: it never holds everything.
  if (writer.policySets && Object.keys(writer.policySets).length > 0) return false;
  // `policySets` on the target is always an escalation for an agent writer.
  const everything: AgentGrant = {
    agent: '*',
    permissions: 'all',
    connectors: 'all',
    env: 'all',
    apps: 'all',
    policySets: { '*': '*' },
  };
  const escalation = await findGrantEscalation({
    writer,
    writerMayPerform,
    allPermissions: AGENT_DEFAULT_CEILING,
    before: new Map(),
    after: new Map([['*', everything]]),
  });
  return escalation === null;
}
