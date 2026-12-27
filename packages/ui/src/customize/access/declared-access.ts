/**
 * What an agent's YAML block says of its connector access, as read-only rows
 * for its Connectors view (Drive-style access, decisions AD41 and AD42):
 *
 *   agents.<a>.accounts.<slug>[]       the accounts it runs as there
 *   agents.<a>.policy_sets.<slug>: {}  its own rule set there, written inline
 *
 * Only the YAML block writes either (the agent page's editor comes with
 * PR4b). The page sends the block back whole on every save, so neither is
 * dropped.
 */
import { OWN_POLICY_SET_REF } from '@kortix/manifest-schema';
import type { AgentConfigBlock, AgentConfigInlinePolicySet } from '@kortix/sdk';

export type DeclaredRules = { kind: 'own'; count: number } | { kind: 'set'; name: string } | { kind: 'base' };

export interface DeclaredAccessRow {
  key: string;
  slug: string;
  /** The account's label. Null: the agent's own set with no account that names it (a built-in connector). */
  account: string | null;
  /** A private account (it names an `owner`). */
  private: boolean;
  /** The account a call runs as when it names none; shown only beside other accounts. */
  isDefault: boolean;
  rules: DeclaredRules;
}

function inlineSet(value: unknown): AgentConfigInlinePolicySet | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as AgentConfigInlinePolicySet) : null;
}

/**
 * One row per declared account, and one per inline set no listed account
 * names. `accounts: false` (path access off): the accounts have no effect,
 * so they are not listed; the inline sets apply either way.
 */
export function declaredAccessRows(block: AgentConfigBlock, options: { accounts: boolean }): DeclaredAccessRow[] {
  const sets = block.policy_sets ?? {};
  const listed = options.accounts ? (block.accounts ?? {}) : {};
  const rows: DeclaredAccessRow[] = [];
  for (const slug of new Set([...Object.keys(sets), ...Object.keys(listed)])) {
    const own = inlineSet(sets[slug]);
    const ownRules: DeclaredRules = { kind: 'own', count: Array.isArray(own?.policies) ? own.policies.length : 0 };
    const entries = Array.isArray(listed[slug]) ? listed[slug] : [];
    if (own && !entries.some((entry) => entry.policy_set === OWN_POLICY_SET_REF)) {
      rows.push({ key: `${slug}:${OWN_POLICY_SET_REF}`, slug, account: null, private: false, isDefault: false, rules: ownRules });
    }
    const marked = entries.findIndex((entry) => entry.default === true);
    const defaultAt = marked >= 0 ? marked : 0;
    entries.forEach((entry, index) => {
      rows.push({
        key: `${slug}:${index}`,
        slug,
        account: entry.account,
        private: Boolean(entry.owner),
        isDefault: entries.length > 1 && index === defaultAt,
        rules: entry.policy_set === OWN_POLICY_SET_REF ? ownRules : entry.policy_set ? { kind: 'set', name: entry.policy_set } : { kind: 'base' },
      });
    });
  }
  return rows;
}
