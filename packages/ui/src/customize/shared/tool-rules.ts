/**
 * What an agent's `tool_permissions` say about one tool, for the agent page's
 * Tools rows and its Tool permissions card. The order is pi's: a bare action
 * applies to every tool; a tool's own key wins over the capability it
 * follows, which wins over `*`; a pattern map (bash command globs) reads as
 * its `*` action, else as custom rules.
 */

import type { ConnectorPolicyAction, PermissionAction, PermissionConfig } from '@kortix/sdk';

export type ToolRule = PermissionAction | 'custom';

/**
 * The capability a tool follows when the rules name no key for the tool
 * itself (developers.mdx, Tool permissions: "Tools that follow a capability").
 */
const FOLLOWS: Record<string, string> = {
  write: 'edit',
  memory: 'edit',
  image_gen: 'edit',
  web_search: 'websearch',
  image_search: 'websearch',
  scrape_webpage: 'webfetch',
};

type RuleValue = PermissionAction | Record<string, PermissionAction>;

/** The rule that decides `tool`: a bare action, a pattern map, or none. */
function ruleValue(permission: PermissionConfig | undefined, tool: string): RuleValue | undefined {
  if (permission === undefined || typeof permission === 'string') return permission;
  const follows = FOLLOWS[tool];
  return (permission[tool] ?? (follows ? permission[follows] : undefined) ?? permission['*']) as RuleValue | undefined;
}

export function toolRule(permission: PermissionConfig | undefined, tool: string): ToolRule | undefined {
  const value = ruleValue(permission, tool);
  if (value === undefined || typeof value === 'string') return value;
  const fallback = value['*'];
  return typeof fallback === 'string' ? fallback : 'custom';
}

/**
 * What the rules do to `tools` (the agent's granted tools), for the Tool
 * permissions card: how many tools ask for some or every call, and what is
 * blocked: a key whose whole rule is `deny` (`*` when the default blocks),
 * then each command pattern that is denied.
 */
export function ruleSummary(permission: PermissionConfig | undefined, tools: string[]): { asking: number; blocked: string[] } {
  const asking = tools.filter((tool) => {
    const value = ruleValue(permission, tool);
    return value === 'ask' || (typeof value === 'object' && Object.values(value).includes('ask'));
  }).length;
  if (permission === undefined) return { asking, blocked: [] };
  if (typeof permission === 'string') return { asking, blocked: permission === 'deny' ? ['*'] : [] };
  const keys = Object.entries(permission)
    .filter(([, value]) => value === 'deny')
    .map(([key]) => key)
    .sort((a, b) => (a === '*' ? -1 : b === '*' ? 1 : 0));
  return { asking, blocked: [...keys, ...deniedPatterns(permission)] };
}

/** The patterns a pattern map denies ("rm -rf *"), across every tool. */
export function deniedPatterns(permission: PermissionConfig | undefined): string[] {
  if (!permission || typeof permission === 'string') return [];
  return Object.values(permission).flatMap((value) =>
    value && typeof value === 'object'
      ? Object.entries(value as Record<string, PermissionAction>)
          .filter(([pattern, action]) => pattern !== '*' && action === 'deny')
          .map(([pattern]) => pattern)
      : [],
  );
}

/**
 * An agent rule's stored action as the Allow / Ask / Block control's choice
 * (AD94). The agent's file keeps allow, ask and deny; connector rules keep
 * always_run, require_approval and block. Only the editor maps them.
 */
const CHOICE_OF: Record<PermissionAction, ConnectorPolicyAction> = { allow: 'always_run', ask: 'require_approval', deny: 'block' };

/** The control's choice for a stored agent action; unset is `'default'`. */
export function agentRuleChoice(action: PermissionAction | undefined): ConnectorPolicyAction | 'default' {
  return action ? CHOICE_OF[action] : 'default';
}

/** The stored agent action for the control's choice; `'default'` unsets it. */
export function agentRuleAction(choice: ConnectorPolicyAction | 'default'): PermissionAction | undefined {
  if (choice === 'default') return undefined;
  return (Object.keys(CHOICE_OF) as PermissionAction[]).find((action) => CHOICE_OF[action] === choice);
}
