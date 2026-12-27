/**
 * Owner decision M5 (Drive-style Access Plan A1.5): at the switch of
 * `path_access` to on, the rules that exist only in the database move into
 * each agent's YAML, in the split's one version (`agent-split-plan.ts`).
 * Pure: the merged manifest and the access rows in, the agents and connectors
 * out. `agent-split.ts` reads the rows (`connectors/agent-access.ts`
 * `loadSplitAccessRows`).
 *
 * What a row of `agent_connector_access` becomes, for each declared agent:
 * - a built-in connector (`kortix`, `kortix_toolbox`): its one row is
 *   `policy_sets.<slug>`. A null set drops that key;
 * - an account connector: `accounts.<slug>`, the default first, one entry
 *   `{ account: <label>, owner?: <user id>, policy_set? }` per row (AD42). An
 *   `accounts.<slug>` with no row is removed: it had no effect while the flag
 *   was off, and keeping it would change the agent at the switch;
 * - the agent's own set (named {@link agentRuleSetName}, used by this agent
 *   alone: no other agent's row or `policy_sets` names it) moves inline into
 *   `policy_sets.<slug>` and leaves the connector entry (AD41). Its rows then
 *   name `own`, and the stored set `<name>` becomes `@<agent>`
 *   (`retireMovedOwnSets`);
 * - a row of an agent the manifest does not declare is skipped and counted:
 *   the first access sync deletes it.
 * An `accounts.<slug>` or `policy_sets.<slug>` that already says what the
 * rows say is kept as written: the same (tree, rows) changes nothing.
 *
 * A row YAML cannot say refuses the switch ({@link AccessMoveRefusal}):
 * `rule_set_missing` (its set is not declared in the YAML or not stored, or
 * names another agent's own set), `account_inactive` (the account's status
 * is not `active`), `account_not_givable` (no account where one is needed,
 * an account on a built-in connector, or an owner YAML cannot name: an
 * agent, a subject, an external owner).
 *
 * {@link effectiveAccess} is the check that the move changed nothing: per
 * agent and connector, which accounts it runs as and the rules of each,
 * before (YAML plus rows, as `accessPolicySet` reads them) and after (YAML
 * alone, as the access sync will write the rows).
 */
import { ACCOUNT_OWNER_ID_RE, KORTIX_PERMISSION_CONNECTOR, OWN_POLICY_SET_REF, agentOwnPolicySetName, agentOwnRuleSet, isTable } from '@kortix/manifest-schema';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { canonicalConnectorAlias } from '../shared/connector-alias';
import { canonicalJson } from './trigger-events/canonical-json';

/** One `agent_connector_access` row as the switch reads it, joined to its connector and account. */
export interface SplitAccessRow {
  agent: string;
  /** The connector's slug, as stored. */
  connector: string;
  /** Null: the row names no account (a built-in connector). */
  connectionId: string | null;
  /** The account of `connectionId` on this connector; null when the row names none, or one of another connector. */
  account: { label: string; ownerType: string; ownerId: string | null; status: string } | null;
  /** A set name (`connector_policy_sets.name`); null: the base rules. */
  policySet: string | null;
  isDefault: boolean;
  /** The set names stored for the connector (`connector_policy_sets`). */
  storedSets: readonly string[];
}

/** The project's access rows, and their hash for the race guard (`agentAccessHash`). */
export interface SplitAccessInput {
  rows: readonly SplitAccessRow[];
  hash: string;
}

export type AccessRefusalReason = 'rule_set_missing' | 'account_inactive' | 'account_not_givable';

/** A row the YAML cannot say: `account` is its label (null: no account). */
export interface AccessMoveRefusal {
  agent: string;
  connector: string;
  account: string | null;
  reason: AccessRefusalReason;
}

/** An own set that moved inline: the stored set `from` becomes `@<agent>`. */
export interface MovedOwnSet {
  agent: string;
  connector: string;
  from: string;
}

export interface AccessMove {
  /** The merged `agents` map after the move. */
  agents: Record<string, unknown>;
  /** The merged `connectors` list after the move: the moved sets leave their entries. */
  connectors: unknown;
  /** Rows of declared agents, now in YAML. */
  moved: number;
  /** Rows of agents the manifest does not declare. */
  skipped: number;
  inlined: MovedOwnSet[];
}

export type AccessMoveResult = { ok: true; move: AccessMove } | { ok: false; refusals: AccessMoveRefusal[] };

/**
 * The set an agent's own rules live in: its name, when that is a valid set
 * name. The same function as `agentRuleSetName` in
 * packages/ui/src/customize/connectors/detail/connector-tools.tsx, which
 * names the set the agent page makes.
 */
export function agentRuleSetName(agent: string): string {
  const name = agent.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '');
  return (name || 'agent').slice(0, 64);
}

const table = (value: unknown): Record<string, unknown> | null => (isTable(value) ? value : null);

/** The key of `map` that names connector `slug` (either alias spelling), or null. */
function keyFor(map: Record<string, unknown> | null, slug: string): string | null {
  if (!map) return null;
  return Object.keys(map).find((key) => canonicalConnectorAlias(key.trim()) === slug) ?? null;
}

/** The value `map` holds for connector `slug`, or undefined. */
function valueFor(map: Record<string, unknown> | null, slug: string): unknown {
  const key = keyFor(map, slug);
  return key === null ? undefined : map![key];
}

/** The `policy_sets` map of each declared connector entry, by canonical slug. */
function declaredSetsOf(connectors: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const entry of Array.isArray(connectors) ? connectors : []) {
    const row = table(entry);
    if (!row || typeof row.slug !== 'string') continue;
    out.set(canonicalConnectorAlias(row.slug.trim()), table(row.policy_sets) ?? {});
  }
  return out;
}

/** Why `row` of a declared agent cannot be said in YAML, or null. `agents`: the merged map. */
function refusalOf(row: SplitAccessRow, agents: Record<string, unknown>, declared: Map<string, Record<string, unknown>>): AccessRefusalReason | null {
  if (isBuiltInConnector(row.connector)) {
    if (row.connectionId !== null) return 'account_not_givable';
  } else {
    const owner = row.account?.ownerType;
    if (row.connectionId === null || !row.account) return 'account_not_givable';
    if (owner !== 'project' && !(owner === 'member' && ACCOUNT_OWNER_ID_RE.test(row.account.ownerId ?? ''))) return 'account_not_givable';
    if (row.account.status !== 'active') return 'account_inactive';
  }
  const set = row.policySet;
  if (set === null) return null;
  if (!row.storedSets.includes(set)) return 'rule_set_missing';
  if (set.startsWith('@')) {
    const inline = valueFor(table(table(agents[row.agent])?.policy_sets), row.connector);
    return set === agentOwnPolicySetName(row.agent) && isTable(inline) ? null : 'rule_set_missing';
  }
  // `own` in `accounts` names the inline set: a declared set of that name cannot be named there.
  if (set === OWN_POLICY_SET_REF && !isBuiltInConnector(row.connector)) return 'rule_set_missing';
  return Object.hasOwn(declared.get(row.connector) ?? {}, set) ? null : 'rule_set_missing';
}

/** A user of a set that is no agent: a `*` entry, which keeps the set where it is. */
const STAYS = '\u0000*';

/** Each (connector, set) an agent's `policy_sets` or rows name, as `<connector>\0<set>` → the agents that name it. */
function setUsers(agents: Record<string, unknown>, rows: readonly SplitAccessRow[], declared: Map<string, Record<string, unknown>>): Map<string, Set<string>> {
  const users = new Map<string, Set<string>>();
  const use = (connector: string, set: string, agent: string) => {
    const key = `${connector}\u0000${set}`;
    users.set(key, (users.get(key) ?? new Set()).add(agent));
  };
  for (const row of rows) if (row.policySet !== null) use(row.connector, row.policySet, row.agent);
  for (const [agent, block] of Object.entries(agents)) {
    for (const [key, value] of Object.entries(table(table(block)?.policy_sets) ?? {})) {
      if (typeof value !== 'string') continue;
      // `*` names the set on every connector, and it stays: the set must stay declared, so it never moves.
      if (key.trim() === '*') for (const slug of declared.keys()) use(slug, value.trim(), STAYS);
      else use(canonicalConnectorAlias(key.trim()), value.trim(), agent);
    }
  }
  return users;
}

/**
 * The own sets that move inline: per agent with rows or a `policy_sets`
 * entry naming {@link agentRuleSetName}, on a connector that declares it, used
 * by no other agent, where the agent holds no inline set on that connector yet.
 */
function ownSetsToMove(agents: Record<string, unknown>, rows: readonly SplitAccessRow[], declared: Map<string, Record<string, unknown>>): MovedOwnSet[] {
  const users = setUsers(agents, rows, declared);
  const moves: MovedOwnSet[] = [];
  for (const [key, who] of users) {
    const [connector, set] = key.split('\u0000') as [string, string];
    if (who.size !== 1) continue;
    const [agent] = [...who] as [string];
    if (set !== agentRuleSetName(agent) || !isTable(declared.get(connector)?.[set])) continue;
    if (isTable(valueFor(table(table(agents[agent])?.policy_sets), connector))) continue;
    moves.push({ agent, connector, from: set });
  }
  return moves.sort((a, b) => `${a.agent}/${a.connector}`.localeCompare(`${b.agent}/${b.connector}`));
}

/** `block` with `key` set to `value`, inserted after the first of `after` it holds when it is new (the written key order). */
function withKey(block: Record<string, unknown>, key: string, value: unknown, after: readonly string[]): Record<string, unknown> {
  if (Object.hasOwn(block, key)) return { ...block, [key]: value };
  const anchor = after.find((candidate) => Object.hasOwn(block, candidate));
  if (!anchor) return { ...block, [key]: value };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(block)) {
    out[k] = v;
    if (k === anchor) out[key] = value;
  }
  return out;
}

/** One YAML account entry for an expressible row: `own` for the agent's own set. */
function accountEntry(row: SplitAccessRow, own: ReadonlySet<string>): Record<string, unknown> {
  const account = row.account!;
  const set = row.policySet === null ? null : own.has(row.policySet) ? OWN_POLICY_SET_REF : row.policySet;
  return {
    account: account.label,
    ...(account.ownerType === 'member' ? { owner: account.ownerId } : {}),
    ...(set !== null ? { policy_set: set } : {}),
  };
}

/** The identity of an account: its owner's user id (empty for a shared account) and its label. */
const accountKey = (owner: unknown, label: unknown) => `${typeof owner === 'string' ? owner : ''}\u0000${String(label)}`;

/** An `accounts.<slug>` list as the access sync reads it: each entry's (account, set), and which is the default. */
function accountsMeaning(list: unknown): string | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const entries = list.map((entry) => table(entry) ?? {});
  const marked = entries.findIndex((entry) => entry.default === true);
  const pairs = entries.map((entry) => [accountKey(entry.owner, entry.account), typeof entry.policy_set === 'string' ? entry.policy_set : null]);
  return canonicalJson({ pairs: [...pairs].sort((a, b) => String(a[0]).localeCompare(String(b[0]))), default: pairs[marked >= 0 ? marked : 0]![0] });
}

/** Rows of one account connector, the default first, then by owner and label. */
function orderedRows(rows: SplitAccessRow[]): SplitAccessRow[] {
  return [...rows].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || accountKey(a.account?.ownerId, a.account?.label).localeCompare(accountKey(b.account?.ownerId, b.account?.label)));
}

/** The keys a block's new `policy_sets` / `accounts` key follows, in the written order (`BLOCK_ORDER_V3`). */
const POLICY_SETS_AFTER = ['connectors_required', 'connectors', 'context', 'codemode', 'extensions', 'commands', 'skills', 'tools'] as const;
const ACCOUNTS_AFTER = ['policy_sets', ...POLICY_SETS_AFTER] as const;

/** Agent `agent`'s block after its rows moved in: `inlined` own sets first, then its rows, then stale `accounts` removed. */
function movedBlock(agent: string, block: Record<string, unknown>, rows: readonly SplitAccessRow[], inlined: readonly MovedOwnSet[], declared: Map<string, Record<string, unknown>>): Record<string, unknown> {
  const sets: Record<string, unknown> = { ...(table(block.policy_sets) ?? {}) };
  const own = new Set<string>([agentOwnPolicySetName(agent)]);
  for (const move of inlined) {
    const body = table(declared.get(move.connector)?.[move.from]) ?? {};
    sets[keyFor(sets, move.connector) ?? move.connector] = {
      ...(typeof body.description === 'string' && body.description.trim() ? { description: body.description } : {}),
      policies: Array.isArray(body.policies) ? body.policies : [],
    };
    own.add(move.from);
  }
  const byConnector = new Map<string, SplitAccessRow[]>();
  for (const row of rows) byConnector.set(row.connector, [...(byConnector.get(row.connector) ?? []), row]);
  const accounts: Record<string, unknown> = { ...(table(block.accounts) ?? {}) };
  for (const [connector, list] of byConnector) {
    if (isBuiltInConnector(connector)) {
      const set = list[0]!.policySet;
      const key = keyFor(sets, connector);
      if (set === null) {
        if (key !== null) delete sets[key];
      } else if (!own.has(set) && sets[key ?? connector] !== set) {
        sets[key ?? connector] = set;
      }
      continue;
    }
    const ordered = orderedRows(list);
    // The first entry is the default; `default: true` says so where a second entry could be moved above it.
    const derived = ordered.map((row, i) => ({ ...accountEntry(row, own), ...(i === 0 && row.isDefault && ordered.length > 1 ? { default: true } : {}) }));
    const key = keyFor(accounts, connector);
    if (key === null || accountsMeaning(accounts[key]) !== accountsMeaning(derived)) accounts[key ?? connector] = derived;
  }
  for (const key of Object.keys(accounts)) {
    if (!byConnector.has(canonicalConnectorAlias(key.trim()))) delete accounts[key];
  }
  let out = { ...block };
  if (Object.keys(sets).length > 0) out = withKey(out, 'policy_sets', sets, POLICY_SETS_AFTER);
  else delete out.policy_sets;
  if (Object.keys(accounts).length > 0) out = withKey(out, 'accounts', accounts, ACCOUNTS_AFTER);
  else delete out.accounts;
  return out;
}

/** The connector entries with each moved set taken out of its entry (an emptied `policy_sets` goes). */
function connectorsWithout(connectors: unknown, inlined: readonly MovedOwnSet[]): unknown {
  if (inlined.length === 0 || !Array.isArray(connectors)) return connectors;
  return connectors.map((entry) => {
    const row = table(entry);
    if (!row || typeof row.slug !== 'string') return entry;
    const slug = canonicalConnectorAlias(row.slug.trim());
    const gone = inlined.filter((move) => move.connector === slug).map((move) => move.from);
    if (gone.length === 0) return entry;
    const sets = { ...(table(row.policy_sets) ?? {}) };
    for (const name of gone) delete sets[name];
    const { policy_sets: _old, ...rest } = row;
    return Object.keys(sets).length > 0 ? { ...row, policy_sets: sets } : rest;
  });
}

/** Move `access` into the merged `agents` map and `connectors` list (module doc). Never mutates its input. */
export function moveAccessIntoAgents(agents: Record<string, unknown>, connectors: unknown, access: SplitAccessInput): AccessMoveResult {
  const declared = declaredSetsOf(connectors);
  const mine = access.rows.filter((row) => isTable(agents[row.agent]));
  const refusals: AccessMoveRefusal[] = [];
  for (const row of mine) {
    const reason = refusalOf(row, agents, declared);
    if (reason) refusals.push({ agent: row.agent, connector: row.connector, account: row.account?.label ?? null, reason });
  }
  if (refusals.length > 0) return { ok: false, refusals };
  const inlined = ownSetsToMove(agents, mine, declared);
  const out: Record<string, unknown> = {};
  for (const [agent, block] of Object.entries(agents)) {
    const rows = mine.filter((row) => row.agent === agent);
    const moves = inlined.filter((move) => move.agent === agent);
    const hasAccounts = isTable(block) && block.accounts !== undefined;
    out[agent] = isTable(block) && (rows.length > 0 || moves.length > 0 || hasAccounts) ? movedBlock(agent, block, rows, moves, declared) : block;
  }
  return { ok: true, move: { agents: out, connectors: connectorsWithout(connectors, inlined), moved: mine.length, skipped: access.rows.length - mine.length, inlined } };
}

// ─── The check: what each agent may do on each connector, before and after ───

/** What an agent may do on one connector: `access` (the accounts and each one's rules, or its grant and rules), and the default account (null: none). */
export interface EffectiveAccess {
  access: string;
  default: string | null;
}

/** The rules a set reference stands for on `connector` for `agent`: `base`, the rules (canonical JSON), or `missing`. */
function setRules(ref: unknown, agent: string, connector: string, agents: Record<string, unknown>, declared: Map<string, Record<string, unknown>>): string {
  if (ref === null || ref === undefined) return 'base';
  const inline = () => valueFor(table(table(agents[agent])?.policy_sets), connector);
  const body = isTable(ref)
    ? ref
    : typeof ref !== 'string'
      ? null
      : ref === agentOwnPolicySetName(agent)
        ? table(inline())
        : ref.startsWith('@')
          ? null
          : table(declared.get(connector)?.[ref]);
  if (!body) return 'missing';
  // AD95: on `kortix` the permission rules are the agent's permissions, not rules it runs under; a set of only them is none.
  const rules = connector === KORTIX_PERMISSION_CONNECTOR ? agentOwnRuleSet(connector, body) : body;
  if (!rules) return 'base';
  return `rules:${canonicalJson(Array.isArray(rules.policies) ? rules.policies : [])}`;
}

/** Whether `block`'s `connectors` grant reaches `connector`. */
function granted(block: Record<string, unknown>, connector: string): string {
  const value = block.connectors;
  if (value === '*' || value === 'all') return 'all';
  if (Array.isArray(value)) return String(value.some((slug) => typeof slug === 'string' && canonicalConnectorAlias(slug.trim()) === connector));
  return canonicalJson(value ?? null);
}

/** Accounts and their rules as one value: the pairs sorted by account. */
const accountsAccess = (pairs: ReadonlyArray<readonly [string, string]>) => `accounts:${canonicalJson([...pairs].sort((a, b) => a[0].localeCompare(b[0])))}`;

/** The account key of a row: a member's account by its owner, a shared one by its label alone. */
const rowAccountKey = (row: SplitAccessRow) => accountKey(row.account?.ownerType === 'member' ? row.account.ownerId : '', row.account?.label);

/**
 * Per `<agent>\0<connector>`: what the agent may do there. With `rows`
 * (before the switch), an agent's rows on a connector decide it: the accounts
 * and each one's set, the marked row is the default (the only row when none is
 * marked, else none). Without them (after), `accounts` and `policy_sets` of
 * the YAML do, as the access sync writes the rows from them: the marked entry,
 * else the first, is the default. A connector with neither keeps the agent's
 * grant and its `policy_sets` entry (`agentPolicySet`).
 */
export function effectiveAccess(raw: Record<string, unknown>, rows: readonly SplitAccessRow[] | null): Map<string, EffectiveAccess> {
  const agents = table(raw.agents) ?? {};
  const declared = declaredSetsOf(raw.connectors);
  const out = new Map<string, EffectiveAccess>();
  for (const [agent, value] of Object.entries(agents)) {
    const block = table(value);
    if (!block) continue;
    const sets = table(block.policy_sets);
    const accounts = table(block.accounts);
    const mine = (rows ?? []).filter((row) => row.agent === agent);
    const slugs = new Set<string>(['kortix', 'kortix_toolbox', ...declared.keys(), ...mine.map((row) => row.connector)]);
    if (!rows) for (const key of Object.keys(accounts ?? {})) slugs.add(canonicalConnectorAlias(key.trim()));
    for (const connector of slugs) {
      const rules = (ref: unknown) => setRules(ref, agent, connector, agents, declared);
      // AD95: a `kortix` set of permission rules only is no rule set: the agent runs under `*`, as with no set.
      const yamlSet = () => {
        const own = valueFor(sets, connector);
        const ruleSet = connector === KORTIX_PERMISSION_CONNECTOR && isTable(own) && agentOwnRuleSet(connector, own) === null ? undefined : own;
        return ruleSet ?? sets?.['*'];
      };
      const onConnector = mine.filter((row) => row.connector === connector);
      const listed = rows ? null : valueFor(accounts, connector);
      let meaning: EffectiveAccess;
      if (isBuiltInConnector(connector)) {
        meaning = { access: `caller:${rules(onConnector.length > 0 ? onConnector[0]!.policySet : yamlSet())}`, default: null };
      } else if (onConnector.length > 0) {
        const marked = onConnector.find((row) => row.isDefault) ?? (onConnector.length === 1 ? onConnector[0] : undefined);
        meaning = { access: accountsAccess(onConnector.map((row) => [rowAccountKey(row), rules(row.policySet)] as const)), default: marked ? rowAccountKey(marked) : null };
      } else if (Array.isArray(listed) && listed.length > 0) {
        const entries = listed.map((entry) => table(entry) ?? {});
        const keys = entries.map((entry) => accountKey(entry.owner, entry.account));
        const pairs = entries.map((entry, i) => [keys[i]!, rules(entry.policy_set === OWN_POLICY_SET_REF ? valueFor(sets, connector) : entry.policy_set)] as const);
        const marked = entries.findIndex((entry) => entry.default === true);
        meaning = { access: accountsAccess(pairs), default: keys[marked >= 0 ? marked : 0]! };
      } else {
        meaning = { access: `grant:${granted(block, connector)}:${rules(yamlSet())}`, default: null };
      }
      out.set(`${agent}\u0000${connector}`, meaning);
    }
  }
  return out;
}

/**
 * The (agent, connector) pairs whose access differs between `before` and
 * `after` ({@link effectiveAccess}). A default that `before` lacked (two
 * accounts, none marked: a call had to name one) may be any account after: it
 * gives no account the agent did not hold.
 */
export function changedAccess(before: ReadonlyMap<string, EffectiveAccess>, after: ReadonlyMap<string, EffectiveAccess>): Array<{ agent: string; connector: string }> {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  return keys
    .filter((key) => {
      const was = before.get(key);
      const now = after.get(key);
      if (!was || !now) return true;
      return was.access !== now.access || (was.default !== null && was.default !== now.default);
    })
    .map((key) => {
      const [agent, connector] = key.split('\u0000') as [string, string];
      return { agent, connector };
    });
}
