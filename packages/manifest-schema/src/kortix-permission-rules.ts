/**
 * An agent's Kortix permissions as rules of its own set on the `kortix`
 * connector (Drive-style Access Plan, decision AD95).
 *
 * With Drive-style access `kortix_permissions` leaves the agent file. The
 * agent's workspace role is its ceiling (AD86); its rule set on `kortix`
 * narrows it. A rule whose
 * `match` starts with `workspace.` names permissions (`workspace.session.start`,
 * `workspace.secret.*`), not operations: no operation id starts with
 * `workspace.`, so the connector rule engine never matches one against a
 * request. Only Allow (`always_run`) and Block (`block`) mean something on a
 * permission; Ask is decided per operation.
 *
 * The permissions are default-deny, as an omitted `kortix_permissions` was:
 *
 *   no `policy_sets.kortix`, or a set with no permission rule   Off
 *   `{ match: "workspace.*", action: always_run }`              every permission (was `"*"`)
 *   Allow rules, then `{ match: "workspace.*", action: block }` those permissions (was a list)
 *
 * For each permission the first permission rule that matches it decides; no
 * match is Block. Every permission allowed reads as `all`.
 *
 * Two forms, read everywhere (`agentBlockKortixPermissions`): the older key
 * `kortix_permissions` and these rules. Only a workspace with Drive-style
 * access (`path_access` on) writes the rules: the switch converts each
 * agent's key (`kortixPermissionsAsRules`, the split), and a save there
 * writes rules (`planKortixPermissionsWrite`). Every other workspace keeps
 * writing the key, so an API that predates the rules never meets a
 * rules-only agent outside a switched workspace. Both conversions keep what
 * the agent may do exactly. Pure, no I/O: the web app bundles it.
 */
import { isHumanOnlyAction, toLegacyAction, toWorkspaceAction, WORKSPACE_ACTION_BY_LEGACY } from '@kortix/shared/workspace-actions';
import { DEPRECATED_KORTIX_PERMISSION_ALIASES, expandKortixPermissionGroup, isEveryGrant, isKortixPermissionGroup } from './constants';
import type { ManifestIssue } from './index';
import { MAX_RULES_PER_POLICY_SET } from './policy-sets';

/** The connector slug the permission rules live on. */
export const KORTIX_PERMISSION_CONNECTOR = 'kortix';
/** A rule whose `match` starts with this names permissions, not operations. */
export const KORTIX_PERMISSION_RULE_PREFIX = 'workspace.';
/** The rule that covers every permission. */
export const KORTIX_ALL_PERMISSIONS_MATCH = 'workspace.*';

export type KortixPermissionRuleAction = 'always_run' | 'block';
export interface KortixPermissionRule {
  match: string;
  action: KortixPermissionRuleAction;
}

/** What an agent's permissions resolve to: every permission, a list (legacy spelling), or none (`[]`, Off). */
export type KortixPermissions = 'all' | string[];

/** Every permission an agent may hold, legacy spelling, catalog order (the agent default ceiling). */
const EVERY_PERMISSION: readonly string[] = Object.keys(WORKSPACE_ACTION_BY_LEGACY);

const isTable = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** True for a rule that names permissions (`workspace.*`), false for an operation or boundary rule. */
export function isKortixPermissionRule(rule: unknown): boolean {
  if (!isTable(rule) || typeof rule.match !== 'string') return false;
  return rule.match.trimStart().slice(0, KORTIX_PERMISSION_RULE_PREFIX.length).toLowerCase() === KORTIX_PERMISSION_RULE_PREFIX;
}

/** The longest `match` a permission rule may have; a longer one is an error (`validateKortixPermissionRules`). */
const KORTIX_PERMISSION_MATCH_MAX = 200;
/** The most permission rules one set may hold; more is an error, and the set grants nothing. */
const KORTIX_PERMISSION_RULES_MAX = 300;

/**
 * A glob, read once: `*` matches any run of characters, dots included; case
 * is ignored. Linear in the name: the literal parts between stars are found
 * left to right, each at its first place after the last (the first part at
 * the start, the last at the end). No regular expression, so no pattern
 * backtracks. Callers bound the glob's length first.
 */
function compileGlob(glob: string): (name: string) => boolean {
  const parts = glob.trim().toLowerCase().split('*');
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  const middle = parts.slice(1, -1).filter((part) => part !== '');
  return (name) => {
    const text = name.toLowerCase();
    if (parts.length === 1) return text === first;
    if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
    let at = first.length;
    const end = text.length - last.length;
    for (const part of middle) {
      const found = text.indexOf(part, at);
      if (found === -1 || found + part.length > end) return false;
      at = found + part.length;
    }
    return true;
  };
}

const isAllow = (action: unknown) => typeof action === 'string' && action.trim().toLowerCase() === 'always_run';

/**
 * Which names one permission rule matches. A `match` over the length bound
 * (a file that skipped validation) is never read: it fails closed, an Allow
 * matching nothing and anything else matching every name.
 */
function ruleMatcher(rule: { match: string; action?: unknown }): (name: string) => boolean {
  if (rule.match.length > KORTIX_PERMISSION_MATCH_MAX) return isAllow(rule.action) ? () => false : () => true;
  return compileGlob(rule.match);
}

/** The rules of an inline set (`{ policies: [...] }`), or [] for anything else. */
function rulesOf(set: unknown): unknown[] {
  return isTable(set) && Array.isArray(set.policies) ? set.policies : [];
}

/**
 * The permissions the rules of an inline `kortix` set give: for each
 * permission the first permission rule that matches it, Allow includes and
 * anything else excludes; no match excludes. No permission rule is Off (`[]`).
 * Every permission included is `all`.
 */
export function kortixPermissionsFromRules(policies: readonly unknown[]): KortixPermissions {
  const rules = policies.filter(isKortixPermissionRule) as Array<{ match: string; action?: unknown }>;
  // More rules than the bound (an error) grant nothing: the read stays bounded for a file that skipped validation.
  if (rules.length === 0 || rules.length > KORTIX_PERMISSION_RULES_MAX) return [];
  const compiled = rules.map((rule) => ({ allow: isAllow(rule.action), matches: ruleMatcher(rule) }));
  const held = EVERY_PERMISSION.filter((legacy) => {
    const name = toWorkspaceAction(legacy);
    return compiled.find((rule) => rule.matches(name))?.allow === true;
  });
  return held.length === EVERY_PERMISSION.length ? 'all' : held;
}

/**
 * The permissions an agent block's `policy_sets.kortix` gives, when the block
 * has no `kortix_permissions`: an inline set by its rules, anything else
 * (no set, a shared set's name) Off. A shared set lives outside the file, and
 * an omitted `kortix_permissions` was Off beside it.
 */
export function kortixPermissionsFromPolicySet(set: unknown): KortixPermissions {
  return isTable(set) ? kortixPermissionsFromRules(rulesOf(set)) : [];
}

/**
 * The permissions an old `kortix_permissions` value granted, legacy spelling:
 * `all` for `"*"` / `all`; else each entry as the grant resolved it (a group
 * expands, a renamed action becomes its leaves, a workspace name its legacy
 * name), kept only when it is a permission. A retired or unknown entry grants
 * nothing. Off (`none`, `[]`, absent) is `[]`.
 */
export function kortixPermissionsFromGrant(value: unknown): KortixPermissions {
  if (isEveryGrant(value)) return 'all';
  if (!Array.isArray(value)) return [];
  const entries = value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim());
  const held = new Set(
    entries.flatMap((entry) =>
      isKortixPermissionGroup(entry)
        ? expandKortixPermissionGroup(entry)
        : Object.hasOwn(DEPRECATED_KORTIX_PERMISSION_ALIASES, entry)
          ? DEPRECATED_KORTIX_PERMISSION_ALIASES[entry]!
          : [toLegacyAction(entry)],
    ),
  );
  return EVERY_PERMISSION.filter((legacy) => held.has(legacy));
}

/** The permission rules that say `permissions`: `all` one Allow, a list one Allow each then Block the rest, Off none. */
export function kortixPermissionRules(permissions: KortixPermissions): KortixPermissionRule[] {
  if (permissions === 'all') return [{ match: KORTIX_ALL_PERMISSIONS_MATCH, action: 'always_run' }];
  if (permissions.length === 0) return [];
  return [
    ...permissions.map((legacy) => ({ match: toWorkspaceAction(legacy), action: 'always_run' as const })),
    { match: KORTIX_ALL_PERMISSIONS_MATCH, action: 'block' as const },
  ];
}

/** Two permission values mean the same: both `all`, or the same set of permissions. */
export function sameKortixPermissions(a: KortixPermissions, b: KortixPermissions): boolean {
  if (a === 'all' || b === 'all') return a === b;
  const left = new Set(a.map(toLegacyAction));
  const right = new Set(b.map(toLegacyAction));
  return left.size === right.size && [...left].every((item) => right.has(item));
}

/**
 * The permissions an agent block reads as, old shape or new: its
 * `kortix_permissions` when the key is there (or the deprecated `kortix_cli`),
 * else its `policy_sets.kortix` rules.
 */
export function agentBlockKortixPermissions(block: Record<string, unknown>): KortixPermissions {
  const key = block.kortix_permissions ?? block.kortix_cli;
  if (key !== undefined && key !== null) return kortixPermissionsFromGrant(key);
  return kortixPermissionsFromPolicySet(isTable(block.policy_sets) ? block.policy_sets[KORTIX_PERMISSION_CONNECTOR] : undefined);
}

/**
 * Whether the agent runs under its inline `kortix` set as a named rule set
 * (`@<agent>`). A set that holds permission rules and no other rule only
 * carries the permissions: the gate reads no rule set for it, so an old
 * `kortix_permissions` list keeps its exact meaning. Any other inline set
 * runs as before.
 */
export function kortixSetRunsAsRuleSet(set: unknown): boolean {
  if (!isTable(set)) return true;
  const rules = rulesOf(set);
  const permissionRules = rules.filter(isKortixPermissionRule).length;
  return permissionRules === 0 || permissionRules < rules.length;
}

/** Why a planned rewrite keeps `kortix_permissions` in the file, or null. */
export type KortixPermissionsKeep =
  | 'shared_set'
  | 'set_has_permission_rules'
  | 'list_needs_rule_set'
  | 'list_grants_nothing'
  | 'list_is_every_permission'
  | 'too_many_rules'
  | 'malformed_set';

/** What to do with `kortix_permissions`: keep it (and why), or delete it and write these rules. */
export type KortixPermissionsPlan =
  | { kind: 'keep'; reason: KortixPermissionsKeep }
  | {
      kind: 'rewrite';
      /** The rules to append to the existing inline set, or the rules of a new set. */
      append: KortixPermissionRule[];
      /** True: write `policy_sets.kortix` as a new inline set. False: append to the existing one (or write nothing). */
      createSet: boolean;
    };

/**
 * The conversion of an old `kortix_permissions` into rules
 * (`kortixPermissionsAsRules`: the switch to Drive-style access): exact, or
 * keep the key. The key is kept where the rules would change what the agent
 * may do or which rules it runs under:
 *
 * - `policy_sets.kortix` names a shared set: the rules cannot go there.
 * - the inline set already has permission rules: the key still decides.
 * - a list beside an inline set with no rule of its own: the set would stop
 *   running as a rule set (`kortixSetRunsAsRuleSet`), and a listed
 *   administration write would no longer ask.
 * - a list with an entry that grants nothing (retired or unknown): the
 *   validator names that entry, and a list of only such entries is not Off
 *   for the gate. A list of every permission is not `"*"` for the gate.
 * - more than {@link MAX_RULES_PER_POLICY_SET} rules.
 */
export function planKortixPermissionsRead(value: unknown, set: unknown): KortixPermissionsPlan {
  if (set !== undefined && set !== null && !isTable(set)) return { kind: 'keep', reason: 'shared_set' };
  if (isTable(set) && !Array.isArray(set.policies)) return { kind: 'keep', reason: 'malformed_set' };
  const rules = rulesOf(set);
  if (rules.some(isKortixPermissionRule)) return { kind: 'keep', reason: 'set_has_permission_rules' };
  const permissions = kortixPermissionsFromGrant(value);
  if (Array.isArray(permissions) && Array.isArray(value)) {
    // A retired or unknown entry grants nothing, and the validator names it: the list stays until it is removed.
    if (value.some((item) => typeof item === 'string' && item.trim() !== '' && kortixPermissionsFromGrant([item]).length === 0)) {
      return { kind: 'keep', reason: 'list_grants_nothing' };
    }
    if (permissions.length === EVERY_PERMISSION.length) return { kind: 'keep', reason: 'list_is_every_permission' };
    if (permissions.length > 0 && isTable(set) && rules.length === 0) return { kind: 'keep', reason: 'list_needs_rule_set' };
  }
  const append = kortixPermissionRules(permissions);
  if (rules.length + append.length > MAX_RULES_PER_POLICY_SET) return { kind: 'keep', reason: 'too_many_rules' };
  return { kind: 'rewrite', append, createSet: !isTable(set) && append.length > 0 };
}

/**
 * The writer's rewrite (an API save that names `kortix_permissions`, the
 * value the client wants): the inline set's permission rules become the ones
 * for `value`, its other rules stay; a set that only carried permissions goes
 * when `value` is Off. Null when the rules cannot say it: a shared or
 * malformed set, an entry that grants nothing (the validator names it), a
 * list of every permission, a list beside an own set with no rule, too many
 * rules. The key is then written as before. Returns the new
 * `policy_sets.kortix` value, `undefined` for none.
 */
export function planKortixPermissionsWrite(
  value: unknown,
  set: unknown,
): { set: { description?: unknown; policies: unknown[] } | undefined } | null {
  if (set !== undefined && set !== null && !isTable(set)) return null;
  if (isTable(set) && !Array.isArray(set.policies)) return null;
  if (Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim() !== '' && kortixPermissionsFromGrant([item]).length === 0)) return null;
  const permissions = kortixPermissionsFromGrant(value);
  if (Array.isArray(permissions) && permissions.length === EVERY_PERMISSION.length) return null;
  // A list beside an own set with no rule at all: that empty set is a rule set the gate reads,
  // and a list in it would make it permissions only (the reader's `list_needs_rule_set`).
  if (Array.isArray(permissions) && permissions.length > 0 && isTable(set) && (set.policies as unknown[]).length === 0) return null;
  if (isTable(set) && sameKortixPermissions(kortixPermissionsFromPolicySet(set), permissions)) return { set: set as { policies: unknown[] } };
  // The set apart from its permission rules: null when it only carried them.
  const rest = kortixSetWithoutPermissionRules(set);
  const base = isTable(rest) ? rest : undefined;
  const policies = [...rulesOf(base), ...kortixPermissionRules(permissions)];
  if (policies.length > MAX_RULES_PER_POLICY_SET) return null;
  if (!base && policies.length === 0) return { set: undefined };
  return { set: { ...(base ?? {}), policies } };
}

/**
 * `agents.<a>.policy_sets.kortix` permission rules (AD95): each is Allow or
 * Block (Ask is set per operation, on the operation's rule), and its `match`
 * names at least one permission. An old `kortix_permissions` the reader could
 * not rewrite (`planKortixPermissionsRead` kept it) is a warning that says why.
 */
export function validateKortixPermissionRules(agents: unknown, path: string, issues: ManifestIssue[]): void {
  if (!isTable(agents)) return;
  for (const [agent, block] of Object.entries(agents)) {
    if (!isTable(block)) continue;
    const set = isTable(block.policy_sets) ? block.policy_sets[KORTIX_PERMISSION_CONNECTOR] : undefined;
    const count = rulesOf(set).filter(isKortixPermissionRule).length;
    if (count > KORTIX_PERMISSION_RULES_MAX) {
      issues.push({
        path: `${path}.${agent}.policy_sets.${KORTIX_PERMISSION_CONNECTOR}.policies`,
        message: `a set holds at most ${KORTIX_PERMISSION_RULES_MAX} permission rules (\`workspace.…\`), not ${count}: with more it grants no permission.`,
        severity: 'error',
      });
      continue;
    }
    rulesOf(set).forEach((rule, index) => {
      if (!isKortixPermissionRule(rule)) return;
      const where = `${path}.${agent}.policy_sets.${KORTIX_PERMISSION_CONNECTOR}.policies[${index}]`;
      const { match, action } = rule as { match: string; action?: unknown };
      const verb = typeof action === 'string' ? action.trim().toLowerCase() : '';
      if (match.length > KORTIX_PERMISSION_MATCH_MAX) {
        issues.push({ path: `${where}.match`, message: `a permission rule's match is at most ${KORTIX_PERMISSION_MATCH_MAX} characters.`, severity: 'error' });
        return;
      }
      if (verb === 'require_approval') {
        issues.push({ path: `${where}.action`, message: 'a permission rule (`workspace.…`) is always_run or block: Ask is set on an operation\'s rule.', severity: 'error' });
      }
      const matches = compileGlob(match);
      const named = EVERY_PERMISSION.filter((legacy) => matches(toWorkspaceAction(legacy)));
      if (named.length === 0) {
        issues.push({ path: `${where}.match`, message: `"${match}" names no permission; the rule does nothing (see kortix validate --scopes).`, severity: 'warning' });
      } else if (verb === 'always_run' && named.every((legacy) => isHumanOnlyAction(legacy))) {
        issues.push({ path: `${where}.match`, message: `"${match}" is an action only a person takes (a credential, a payment, deleting the workspace): allowing it grants nothing, the agent always asks.`, severity: 'warning' });
      }
    });
    // Two answers to one question: the key and permission rules beside it.
    if (block.kortix_permissions !== undefined && block.kortix_cli === undefined && rulesOf(set).some(isKortixPermissionRule)) {
      issues.push({ path: `${path}.${agent}.kortix_permissions`, message: KEEP_MESSAGES.set_has_permission_rules, severity: 'error' });
    }
  }
}

/** The fix id of the warning on `kortix_permissions` in a workspace with Drive-style access. */
export const KORTIX_PERMISSIONS_KEY_FIX = 'agent-kortix-permissions';

/**
 * The warnings on `agents.<a>.kortix_permissions` in a workspace with
 * Drive-style access (`path_access` on), where the agents' permissions are
 * rules: the server adds them to its validation there, and no other
 * validation says them. A key the rules can say exactly names the rules
 * (`fix` {@link KORTIX_PERMISSIONS_KEY_FIX}); a key they cannot says why it
 * stays. Both forms at once is the validator's error, not repeated here.
 */
export function kortixPermissionsKeyIssues(agents: unknown, path: string): ManifestIssue[] {
  if (!isTable(agents)) return [];
  const issues: ManifestIssue[] = [];
  for (const [agent, block] of Object.entries(agents)) {
    if (!isTable(block) || block.kortix_permissions === undefined || block.kortix_cli !== undefined) continue;
    const set = isTable(block.policy_sets) ? block.policy_sets[KORTIX_PERMISSION_CONNECTOR] : undefined;
    const plan = planKortixPermissionsRead(block.kortix_permissions, set);
    const where = `${path}.${agent}.kortix_permissions`;
    if (plan.kind === 'rewrite') {
      issues.push({ path: where, message: KEY_IN_SWITCHED_WORKSPACE, severity: 'warning', fix: KORTIX_PERMISSIONS_KEY_FIX });
    } else if (plan.reason !== 'set_has_permission_rules') {
      issues.push({ path: where, message: KEEP_MESSAGES[plan.reason], severity: 'warning' });
    }
  }
  return issues;
}

const KEY_IN_SWITCHED_WORKSPACE =
  '`kortix_permissions` is the older form. With Drive-style access, an agent\'s Kortix permissions are rules in `policy_sets.kortix`, capped by its role: ' +
  '`"*"` is `{ match: "workspace.*", action: always_run }`, a list is one Allow rule per permission then `{ match: "workspace.*", action: block }`. ' +
  'The key still decides; the next save of the agent writes the rules.';

/**
 * `block` with its `kortix_permissions` written as permission rules of its
 * own set on `kortix` ({@link planKortixPermissionsRead}: exact, or the key
 * stays). The new set takes the key's place in the block. Null when nothing
 * changes. The switch to Drive-style access runs it on every agent.
 */
export function kortixPermissionsAsRules(block: Record<string, unknown>): Record<string, unknown> | null {
  // Beside the deprecated `kortix_cli` the pair is a conflict, and it stays an error (`agent-kortix-cli`).
  if (block.kortix_permissions === undefined || block.kortix_cli !== undefined) return null;
  const sets = block.policy_sets;
  if (sets !== undefined && !isTable(sets)) return null;
  const set = sets?.[KORTIX_PERMISSION_CONNECTOR];
  const plan = planKortixPermissionsRead(block.kortix_permissions, set);
  if (plan.kind === 'keep') return null;
  const nextSets: Record<string, unknown> | undefined = plan.createSet
    ? { ...(sets ?? {}), [KORTIX_PERMISSION_CONNECTOR]: { policies: plan.append } }
    : plan.append.length > 0
      ? { ...sets, [KORTIX_PERMISSION_CONNECTOR]: { ...(set as Record<string, unknown>), policies: [...rulesOf(set), ...plan.append] } }
      : sets;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (key === 'kortix_permissions') {
      if (sets === undefined && nextSets !== undefined) out.policy_sets = nextSets;
    } else if (key === 'policy_sets') out.policy_sets = nextSets;
    else out[key] = value;
  }
  return out;
}

const KEEP_MESSAGES: Record<KortixPermissionsKeep, string> = {
  shared_set: '`kortix_permissions` is deprecated, and it stays because `policy_sets.kortix` names a shared set: write the agent\'s own set inline to move its permissions into rules.',
  set_has_permission_rules: '`kortix_permissions` and the permission rules in `policy_sets.kortix` say the same thing twice: delete `kortix_permissions` (the rules are the current shape).',
  list_needs_rule_set: '`kortix_permissions` is deprecated, and it stays because the agent\'s `policy_sets.kortix` has no rule of its own: add a rule there, or move the list into permission rules by hand.',
  list_grants_nothing: '`kortix_permissions` is deprecated, and it stays while it lists an entry that grants nothing (retired or unknown): remove that entry, and the list moves into rules.',
  list_is_every_permission: '`kortix_permissions` is deprecated, and this list names every permission: write `{ match: "workspace.*", action: always_run }` in `policy_sets.kortix` instead.',
  too_many_rules: `\`kortix_permissions\` is deprecated, and as rules it would pass ${MAX_RULES_PER_POLICY_SET} rules in \`policy_sets.kortix\`: use permission groups (\`workspace.session.*\`).`,
  malformed_set: '`kortix_permissions` is deprecated, and it stays because `policy_sets.kortix` is not a set of `policies`.',
};

/**
 * An inline `kortix` set without its permission rules: the rule set the agent
 * runs under, apart from its permissions. Null when the set held permission
 * rules and nothing else (no other rule, no description): it only carries
 * the permissions, which a grant compares as `permissions`. A set with no
 * permission rule, and anything that is not an inline set, is returned as is.
 */
export function kortixSetWithoutPermissionRules(set: unknown): unknown {
  if (!isTable(set) || !Array.isArray(set.policies)) return set;
  const policies = set.policies.filter((rule) => !isKortixPermissionRule(rule));
  if (policies.length === set.policies.length) return set;
  return policies.length > 0 || set.description !== undefined ? { ...set, policies } : null;
}

/** `agents.<a>.policy_sets` with the `kortix` set's permission rules left out (`kortixSetWithoutPermissionRules`). */
export function policySetsWithoutPermissionRules(policySets: unknown): unknown {
  if (!isTable(policySets) || !(KORTIX_PERMISSION_CONNECTOR in policySets)) return policySets;
  const kortix = kortixSetWithoutPermissionRules(policySets[KORTIX_PERMISSION_CONNECTOR]);
  const { [KORTIX_PERMISSION_CONNECTOR]: _old, ...rest } = policySets;
  if (kortix !== null) return { ...rest, [KORTIX_PERMISSION_CONNECTOR]: kortix };
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Agent `<a>`'s own inline set on connector `slug` as the rule set it runs
 * under (AD41), or null when it runs under none. On `kortix` the permission
 * rules are left out (AD95), and a set of permission rules only is no rule
 * set (`kortixSetRunsAsRuleSet`): the access rows, the stored `@<a>` set and
 * the rules page read it as the grant does.
 */
export function agentOwnRuleSet(slug: string, set: unknown): Record<string, unknown> | null {
  if (!isTable(set)) return null;
  if (slug !== KORTIX_PERMISSION_CONNECTOR || !Array.isArray(set.policies)) return set;
  if (!kortixSetRunsAsRuleSet(set)) return null;
  return { ...set, policies: set.policies.filter((rule) => !isKortixPermissionRule(rule)) };
}

/** The permission rules of an inline `kortix` set, in order (empty for anything else): a write of its other rules keeps them. */
export function kortixPermissionRulesIn(set: unknown): Record<string, unknown>[] {
  if (!isTable(set) || !Array.isArray(set.policies)) return [];
  return set.policies.filter((rule): rule is Record<string, unknown> => isKortixPermissionRule(rule));
}
