/**
 * Connector policy sets: named rule sets on one connector that an agent can
 * be given (`connectors[].policy_sets`, `agents.<name>.policy_sets`), an
 * agent's own set written inline in its block, and the accounts an agent runs
 * as (`agents.<name>.accounts`).
 *
 * Dependency-free (like `connector-headers.ts`, but for the leaf
 * `@kortix/shared/built-in-connectors`) so the validator, the JSON Schema and
 * apps/api's parser share one ruleset without an import cycle.
 */
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { CONNECTOR_POLICY_ACTIONS, isEveryGrant } from './constants';
import type { ManifestIssue } from './index';

/** A set name. `base` is reserved: it names the connector's base rules. */
export const POLICY_SET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const RESERVED_POLICY_SET_NAME = 'base';
export const MAX_POLICY_SETS_PER_CONNECTOR = 32;
export const MAX_RULES_PER_POLICY_SET = 200;
/** Providers whose connectors have no manifest entry sync writes back. */
export const POLICY_SETS_UNSUPPORTED_PROVIDERS = ['channel', 'computer'] as const;

/**
 * An agent's own rule set (Drive-style Access Plan A1.6, decision AD41) is
 * written inline in its block, `agents.<a>.policy_sets.<slug>: { description,
 * policies }`, so the agent's file holds its rules and the file's level
 * guards them (owner decision M4). The materializer stores it as the
 * `connector_policy_sets` row `@<a>` of that connector, and the grant names
 * `@<a>`, so the gateway reads it as any set. `@` fails
 * {@link POLICY_SET_NAME_RE}: the name never collides with a set a person
 * names, and no `policy_sets` value can name it.
 */
export const AGENT_OWN_POLICY_SET_PREFIX = '@';

/** The stored name of agent `agent`'s own (inline) set: `@<agent>`. */
export function agentOwnPolicySetName(agent: string): string {
  return `${AGENT_OWN_POLICY_SET_PREFIX}${agent}`;
}

/**
 * The `accounts.<slug>[].policy_set` value that names the agent's own
 * inline set on that connector (`policy_sets.<slug>`). A set the connector
 * declares may also be named `own` (today's manifests keep it): an entry
 * that says `own` on such a connector is then an error, never a guess.
 */
export const OWN_POLICY_SET_REF = 'own';

/** At most this many accounts per agent and connector: the access route's limit (`AccessInputSchema`). */
export const MAX_AGENT_ACCOUNTS_PER_CONNECTOR = 50;
/** An account's label is at most this long: `connector_connections.label`. */
export const AGENT_ACCOUNT_LABEL_MAX = 255;
/** The keys of one `accounts.<slug>[]` entry. */
export const AGENT_ACCOUNT_KEYS = ['account', 'owner', 'policy_set', 'default'] as const;
/**
 * `owner` is a user id, which is a UUID. Refusing any other text keeps an
 * email address (personal data) out of the file: an account is named by its
 * label and its owner's id only (AD42), never by a connection id or a secret.
 */
export const ACCOUNT_OWNER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The reason a set name is refused, or null when it is valid. */
export function policySetNameError(name: unknown): string | null {
  if (typeof name !== 'string' || !POLICY_SET_NAME_RE.test(name)) {
    return 'a policy set name is lowercase letters, digits, "_" or "-" (at most 64 characters).';
  }
  if (name === RESERVED_POLICY_SET_NAME) return '"base" is reserved: it names the connector\'s base rules.';
  return null;
}

/** Shape check of one rule list (`policies` or a set's `policies`). */
export function validatePolicyRuleList(policies: unknown, where: string, issues: ManifestIssue[]): void {
  if (policies === undefined) return;
  if (!Array.isArray(policies)) {
    issues.push({ path: where, message: 'must be an array of tables.', severity: 'error' });
    return;
  }
  policies.forEach((p, j) => {
    const pwhere = `${where}[${j}]`;
    if (!isTable(p)) {
      issues.push({ path: pwhere, message: 'must be a table.', severity: 'error' });
      return;
    }
    if (typeof p.match !== 'string' || !p.match.trim()) {
      issues.push({ path: `${pwhere}.match`, message: 'match glob is required.', severity: 'error' });
    }
    const action = typeof p.action === 'string' ? p.action.trim().toLowerCase() : '';
    if (!CONNECTOR_POLICY_ACTIONS.some((known) => known === action)) {
      issues.push({
        path: `${pwhere}.action`,
        message: `action must be one of: ${CONNECTOR_POLICY_ACTIONS.join(', ')} (got "${action || 'unset'}").`,
        severity: 'error',
      });
    }
  });
}

/** `connectors[i].policy_sets`: a map of set name → `{ description?, policies? }`. */
export function validateConnectorPolicySets(
  entry: Record<string, unknown>,
  where: string,
  issues: ManifestIssue[],
): void {
  const sets = entry.policy_sets;
  if (sets === undefined) return;
  const path = `${where}.policy_sets`;
  const provider = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
  if ((POLICY_SETS_UNSUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
    issues.push({ path, message: `${provider} connectors cannot carry policy sets.`, severity: 'error' });
    return;
  }
  if (!isTable(sets)) {
    issues.push({ path, message: 'must be a map of set name → { description, policies }.', severity: 'error' });
    return;
  }
  const names = Object.keys(sets);
  if (names.length > MAX_POLICY_SETS_PER_CONNECTOR) {
    issues.push({ path, message: `at most ${MAX_POLICY_SETS_PER_CONNECTOR} policy sets per connector.`, severity: 'error' });
  }
  for (const name of names) {
    const swhere = `${path}.${name}`;
    const nameError = policySetNameError(name);
    if (nameError) issues.push({ path: swhere, message: nameError, severity: 'error' });
    const set = sets[name];
    if (!isTable(set)) {
      issues.push({ path: swhere, message: 'must be a table with `description` and `policies`.', severity: 'error' });
      continue;
    }
    validatePolicySetBody(set, swhere, issues);
  }
}

/** One set's `{ description?, policies? }`: its keys, its description, at most {@link MAX_RULES_PER_POLICY_SET} rules, each rule. */
function validatePolicySetBody(set: Record<string, unknown>, where: string, issues: ManifestIssue[]): void {
  for (const key of Object.keys(set)) {
    if (key !== 'description' && key !== 'policies') {
      issues.push({ path: `${where}.${key}`, message: 'a policy set holds only `description` and `policies`.', severity: 'error' });
    }
  }
  if (set.description !== undefined && typeof set.description !== 'string') {
    issues.push({ path: `${where}.description`, message: 'must be a string.', severity: 'error' });
  }
  if (Array.isArray(set.policies) && set.policies.length > MAX_RULES_PER_POLICY_SET) {
    issues.push({ path: `${where}.policies`, message: `at most ${MAX_RULES_PER_POLICY_SET} rules per policy set.`, severity: 'error' });
  }
  validatePolicyRuleList(set.policies, `${where}.policies`, issues);
}

/**
 * An agent's own set, inline (`agents.<a>.policy_sets.<slug>`, AD41): the
 * same body as a connector's set, and `policies` is required (`[]` for no
 * rule), so a typo never leaves an empty set that reads as the base rules.
 */
export function validateInlinePolicySet(set: Record<string, unknown>, where: string, issues: ManifestIssue[]): void {
  validatePolicySetBody(set, where, issues);
  if (set.policies === undefined) {
    issues.push({ path: `${where}.policies`, message: 'an inline policy set needs `policies`: a list of rules (`[]` for none).', severity: 'error' });
  }
}

/** The set names each connector declares, by slug. */
function declaredSets(connectors: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!Array.isArray(connectors)) return out;
  for (const entry of connectors) {
    if (!isTable(entry) || typeof entry.slug !== 'string') continue;
    out.set(entry.slug.trim(), new Set(isTable(entry.policy_sets) ? Object.keys(entry.policy_sets) : []));
  }
  return out;
}

/** The provider each declared connector names (lowercase), by slug. */
function declaredProviders(connectors: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(connectors)) return out;
  for (const entry of connectors) {
    if (!isTable(entry) || typeof entry.slug !== 'string') continue;
    out.set(entry.slug.trim(), typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '');
  }
  return out;
}

/** The connector slugs an agent block grants: `'all'` (`"*"` / `all`), or a list. */
function grantedConnectors(block: Record<string, unknown>): 'all' | Set<string> {
  const value = block.connectors;
  if (isEveryGrant(value)) return 'all';
  if (Array.isArray(value)) {
    return new Set(value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()));
  }
  return new Set();
}

/**
 * `agents.<name>.policy_sets` cross-check (v2 and v3 map-shaped agents).
 *
 * - The value must be a map of connector slug → set name, or → the agent's
 *   own set inline (`{ description, policies }`, AD41).
 * - A set that the connector does not declare, or the reserved `base`, is an
 *   ERROR. The runtime keeps the entry and blocks the connector for that
 *   agent (`policy_set_missing`), so the agent itself stays declared.
 * - A slug that is not a declared connector, or not granted to the agent, is a
 *   WARNING: the agent cannot call that connector, so the entry does nothing.
 *   Channel connectors are reachable through the channel allowance, so only
 *   an undeclared slug warns for them.
 * - An inline set: its rules as a connector set's ({@link validateInlinePolicySet}).
 *   A built-in connector (`kortix`, `kortix_toolbox`) needs no declaration and
 *   no grant: every agent holds it. A declared `channel` or `computer`
 *   connector carries no set: an ERROR.
 */
export function validateAgentPolicySetRefs(
  agents: unknown,
  connectors: unknown,
  path: string,
  issues: ManifestIssue[],
): void {
  if (!isTable(agents)) return;
  const sets = declaredSets(connectors);
  const providers = declaredProviders(connectors);
  for (const [agent, block] of Object.entries(agents)) {
    if (!isTable(block) || block.policy_sets === undefined) continue;
    const where = `${path}.${agent}.policy_sets`;
    const map = block.policy_sets;
    if (!isTable(map)) {
      issues.push({ path: where, message: 'must be a map of connector slug → policy set name.', severity: 'error' });
      continue;
    }
    const granted = grantedConnectors(block);
    for (const [slug, setName] of Object.entries(map)) {
      const ewhere = `${where}.${slug}`;
      if (isTable(setName)) {
        validateInlineSetRef(agent, slug, setName, ewhere, providers.get(slug), granted, issues);
        continue;
      }
      if (typeof setName !== 'string' || !setName.trim()) {
        issues.push({ path: ewhere, message: 'must be a policy set name, or the agent\'s own set inline: `{ description, policies }`.', severity: 'error' });
        continue;
      }
      const declared = sets.get(slug);
      if (!declared) {
        issues.push({ path: ewhere, message: `"${slug}" is not a declared connector with policy sets; the entry does nothing.`, severity: 'warning' });
        continue;
      }
      if (granted !== 'all' && !granted.has(slug)) {
        issues.push({ path: ewhere, message: `agent "${agent}" is not granted connector "${slug}"; the entry does nothing.`, severity: 'warning' });
      }
      if (setName === RESERVED_POLICY_SET_NAME) {
        issues.push({ path: ewhere, message: 'remove the entry to use the base rules; "base" is not a set name.', severity: 'error' });
      } else if (!declared.has(setName)) {
        issues.push({
          path: ewhere,
          message: `connector "${slug}" has no policy set "${setName}"${declared.size ? ` (sets: ${[...declared].join(', ')})` : ''}. Calls on it by this agent are blocked until it exists.`,
          severity: 'error',
        });
      }
    }
  }
}

/** One inline set of agent `agent` on connector `slug` (`provider`: the declared connector's, undefined when undeclared). */
function validateInlineSetRef(
  agent: string,
  slug: string,
  set: Record<string, unknown>,
  where: string,
  provider: string | undefined,
  granted: 'all' | Set<string>,
  issues: ManifestIssue[],
): void {
  validateInlinePolicySet(set, where, issues);
  if (isBuiltInConnector(slug)) return;
  if (provider === undefined) {
    issues.push({ path: where, message: `"${slug}" is not a declared connector; the inline set does nothing.`, severity: 'warning' });
    return;
  }
  if ((POLICY_SETS_UNSUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
    issues.push({ path: where, message: `${provider} connectors cannot carry policy sets.`, severity: 'error' });
    return;
  }
  if (granted !== 'all' && !granted.has(slug)) {
    issues.push({ path: where, message: `agent "${agent}" is not granted connector "${slug}"; the entry does nothing.`, severity: 'warning' });
  }
}

/**
 * `agents.<name>.accounts` (Drive-style Access Plan A1.6, decision AD42):
 * connector slug → the accounts the agent runs as there, 1 to
 * {@link MAX_AGENT_ACCOUNTS_PER_CONNECTOR}, each `{ account, owner?,
 * policy_set?, default? }`. It is the YAML form of `agent_connector_access`.
 *
 * With `path_access` on, it is what the agent runs as: the switch moves the
 * access rows into it, and the access sync derives the rows from it (A1.5).
 * A config change that adds a private account (an entry with `owner`),
 * changes its `policy_set` or makes it the default needs that owner (the
 * API's `account_owner_only`). With `path_access` off, Kortix validates and
 * stores it, and no code reads it for access.
 *
 * - `account` is the account's label (required). `owner` is the user id of
 *   a private account's owner ({@link ACCOUNT_OWNER_ID_RE}); omitted: a
 *   shared account. A repeated (owner, account) pair is an ERROR.
 * - `policy_set` is a set the connector declares, or `own` for this agent's
 *   inline `policy_sets.<slug>` ({@link OWN_POLICY_SET_REF}). Omitted: the
 *   base rules. An unknown set, `base`, or `own` with no inline set (or on a
 *   connector that declares a set named `own`) is an ERROR.
 * - `default: true` marks at most one entry (none marked: the first).
 * - A built-in connector has no accounts (it acts as its caller): an ERROR;
 *   its one row is `policy_sets.<slug>`. An undeclared slug is a WARNING.
 * Every problem is an error, never an ignored key: when the key takes
 * effect, a mistyped `policy_set` must turn the agent off, never fall back
 * to the base rules.
 */
export function validateAgentAccounts(agents: unknown, connectors: unknown, path: string, issues: ManifestIssue[]): void {
  if (!isTable(agents)) return;
  const sets = declaredSets(connectors);
  const error = (at: string, message: string) => void issues.push({ path: at, message, severity: 'error' });
  for (const [agent, block] of Object.entries(agents)) {
    if (!isTable(block) || block.accounts === undefined) continue;
    const where = `${path}.${agent}.accounts`;
    if (!isTable(block.accounts)) {
      error(where, 'must be a map of connector slug → a list of accounts `{ account, owner, policy_set, default }`.');
      continue;
    }
    const inline = isTable(block.policy_sets) ? block.policy_sets : {};
    for (const [slug, list] of Object.entries(block.accounts)) {
      const swhere = `${where}.${slug}`;
      if (isBuiltInConnector(slug)) {
        error(swhere, `${slug} has no accounts: it acts as its caller. Set this agent's rules on it with \`policy_sets.${slug}\`.`);
        continue;
      }
      if (!Array.isArray(list) || list.length < 1 || list.length > MAX_AGENT_ACCOUNTS_PER_CONNECTOR) {
        error(swhere, `must be a list of 1 to ${MAX_AGENT_ACCOUNTS_PER_CONNECTOR} accounts \`{ account, owner, policy_set, default }\`.`);
        continue;
      }
      const declared = sets.get(slug);
      if (!declared) issues.push({ path: swhere, message: `"${slug}" is not a declared connector; the entry does nothing.`, severity: 'warning' });
      const seen = new Set<string>();
      let defaults = 0;
      list.forEach((entry, i) => {
        const ewhere = `${swhere}[${i}]`;
        if (!isTable(entry)) return error(ewhere, 'must be a table `{ account, owner, policy_set, default }`.');
        for (const key of Object.keys(entry)) {
          if (!(AGENT_ACCOUNT_KEYS as readonly string[]).includes(key)) error(`${ewhere}.${key}`, `unknown key "${key}". An account entry holds: ${AGENT_ACCOUNT_KEYS.join(', ')}.`);
        }
        const account = typeof entry.account === 'string' ? entry.account.trim() : '';
        if (!account || account.length > AGENT_ACCOUNT_LABEL_MAX) error(`${ewhere}.account`, `the account's label is required (at most ${AGENT_ACCOUNT_LABEL_MAX} characters).`);
        const owner = typeof entry.owner === 'string' ? entry.owner.trim() : '';
        if (entry.owner !== undefined && !ACCOUNT_OWNER_ID_RE.test(owner)) {
          error(`${ewhere}.owner`, "must be the user id of the private account's owner. Leave it out for a shared account.");
        }
        if (entry.default !== undefined && typeof entry.default !== 'boolean') error(`${ewhere}.default`, 'must be a boolean.');
        if (entry.default === true && ++defaults > 1) error(`${ewhere}.default`, 'at most one account per connector is the default.');
        if (account) {
          const key = `${owner.toLowerCase()}\u0000${account}`;
          if (seen.has(key)) error(ewhere, `account "${account}"${owner ? ' of this owner' : ''} is listed twice.`);
          seen.add(key);
        }
        validateAccountPolicySet(entry.policy_set, `${ewhere}.policy_set`, slug, declared, isTable(inline[slug]), issues);
      });
    }
  }
}

/** One account's `policy_set`: a set connector `slug` declares (`declared`; undefined: undeclared), or `own` with an inline set. */
function validateAccountPolicySet(
  value: unknown,
  where: string,
  slug: string,
  declared: Set<string> | undefined,
  hasInline: boolean,
  issues: ManifestIssue[],
): void {
  if (value === undefined) return;
  const error = (message: string) => void issues.push({ path: where, message, severity: 'error' });
  if (typeof value !== 'string' || !value.trim()) return error(`must be a policy set name, or \`${OWN_POLICY_SET_REF}\` for this agent's inline set.`);
  const name = value.trim();
  if (name === RESERVED_POLICY_SET_NAME) return error('leave `policy_set` out to use the base rules; "base" is not a set name.');
  if (name === OWN_POLICY_SET_REF) {
    if (declared?.has(OWN_POLICY_SET_REF)) {
      return error(`connector "${slug}" declares a set named "${OWN_POLICY_SET_REF}", and "${OWN_POLICY_SET_REF}" names this agent's inline set. Rename that set.`);
    }
    if (!hasInline) return error(`"${OWN_POLICY_SET_REF}" names this agent's inline set \`policy_sets.${slug}\`, which it does not have.`);
    return;
  }
  if (declared && !declared.has(name)) {
    error(`connector "${slug}" has no policy set "${name}"${declared.size ? ` (sets: ${[...declared].join(', ')})` : ''}.`);
  }
}
