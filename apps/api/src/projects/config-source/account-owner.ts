/**
 * The owner check of a private account in an agent's YAML (Drive-style
 * Access Plan A1.5; design §4 item 5, moved into PR2b). With `path_access`
 * on, an agent's `accounts.<connector>` list is what the agent runs as: the
 * connector sync writes it into `agent_connector_access`
 * (connectors/agent-access.ts `reconcileAgentConnectorAccess`). A private
 * account (an entry with `owner`) carries its owner's credentials, so only
 * that owner may give it to an agent, as the access route refuses with 403
 * `account_owner_only` (connectors/agent-access.ts `setAgentConnectorAccess`).
 *
 * `applyConfigChange` asks {@link ungivablePrivateAccounts} with the merged
 * manifest before and after a change (check 4 of
 * config-source/apply-change.ts). Pure: no read, no write.
 */
import { canonicalConnectorAlias } from '../../shared/connector-alias';

/**
 * Whether a change of only the rules (`policy_set`) of a private entry the
 * owner already gave, or one that makes it the default account, needs that
 * owner too. True (fail closed): the access route refuses every write of a
 * private account by anyone but its owner, a change of its rules included.
 * A removal never needs the owner.
 */
export const PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER = true;

/**
 * Decision AD52 (Drive-style Access Plan A7.4): a person who accepts a
 * suggestion (manage on the agent's file) may accept a private account that
 * the suggestion's author owns, when the author wrote it as that person with
 * their full identity (`actsAsFullIdentity`; the held record keeps
 * `author_full_identity`). The owner gave it by writing it; the manager
 * decides only whether the agent gets it. An agent session's held change is
 * no person's suggestion, and still needs the owner to accept it. False:
 * every accept of a private account needs its owner, as before A7.4.
 */
export const SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT = true;

/** One private entry of an agent's `accounts`: who gives it, and what it runs under. */
export interface PrivateAccountEntry {
  agent: string;
  /** The connector slug, canonical. */
  connector: string;
  /** The account's label, trimmed. */
  account: string;
  /** The owner's user id, trimmed, lower case. */
  owner: string;
  /** `policy_set` as written (trimmed); null: the base rules. */
  policySet: string | null;
  /** The default account of its list: the entry marked `default: true`, else the first. */
  isDefault: boolean;
}

const tableOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const keyOf = (e: PrivateAccountEntry) => `${e.agent}\u0000${e.connector}\u0000${e.owner}\u0000${e.account}`;

/** Every private entry of the agents of `manifest` (a parsed, merged manifest); none for a manifest that is not a table. */
export function privateAccountEntries(manifest: unknown): PrivateAccountEntry[] {
  const out: PrivateAccountEntry[] = [];
  for (const [agent, value] of Object.entries(tableOf(tableOf(manifest)?.agents) ?? {})) {
    for (const [key, list] of Object.entries(tableOf(tableOf(value)?.accounts) ?? {})) {
      if (!Array.isArray(list)) continue;
      const entries = list.map((entry) => tableOf(entry) ?? {});
      const marked = entries.findIndex((entry) => entry.default === true);
      entries.forEach((entry, index) => {
        const owner = typeof entry.owner === 'string' ? entry.owner.trim().toLowerCase() : '';
        if (!owner) return;
        const set = typeof entry.policy_set === 'string' ? entry.policy_set.trim() : '';
        out.push({
          agent,
          connector: canonicalConnectorAlias(key.trim()),
          account: typeof entry.account === 'string' ? entry.account.trim() : '',
          owner,
          policySet: set === '' ? null : set,
          isDefault: index === (marked >= 0 ? marked : 0),
        });
      });
    }
  }
  return out;
}

/**
 * The private entries of `after` that `caller` may not give: each entry the
 * change adds (a new agent, connector, label or owner makes a new entry), and,
 * while {@link PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER}, each given entry
 * whose `policy_set` changes or that becomes the default, unless `caller` is
 * its owner. `caller` null: not a person acting with their full identity (an
 * agent session, an automerge): no entry is theirs to give. `author`: see
 * {@link SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT}. `before` null: the
 * version before does not read, so every private entry counts as added.
 * A change of the rules inside a set (the agent's inline `own` set, or a
 * shared set of the connector) is no change of an entry: it needs no owner,
 * as the access route does not ask the owner for a set's rules either.
 */
export function ungivablePrivateAccounts(
  before: unknown,
  after: unknown,
  caller: { userId: string } | null,
  /** AD52: the author of the suggestion being accepted, who gave each private account of theirs by writing it. */
  author: { userId: string } | null = null,
): PrivateAccountEntry[] {
  const given = new Map(privateAccountEntries(before).map((e) => [keyOf(e), e]));
  const owners = new Set([caller, SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT ? author : null].flatMap((who) => (who ? [who.userId.trim().toLowerCase()] : [])));
  return privateAccountEntries(after).filter((entry) => {
    if (owners.has(entry.owner)) return false;
    const was = given.get(keyOf(entry));
    if (!was) return true;
    if (!PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER) return false;
    return was.policySet !== entry.policySet || (entry.isDefault && !was.isDefault);
  });
}
