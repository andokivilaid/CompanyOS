/**
 * What a tool likely does, for grouping and rule templates (`likely_risk` on
 * the admin connector list). The gateway enforces `risk`, never this: for a
 * Composio tool that is the reviewed classifier's answer
 * (action-risk.ts), which says `read` only with no write word in the name or
 * the description. The risk of an MCP tool with no annotation, and of a
 * managed-app tool the classifier could not prove a read, is the fail-closed
 * fallback `write`, so there the name decides
 * (`inferToolRisk`); an HTTP method, a GraphQL mutation or an annotation is
 * authoritative. `destructive` is a write.
 *
 * Rule-set templates:
 * - `read_only`, `ask_before_writes`: one rule per tool that is not likely a
 *   read. A tool whose name says nothing gets the rule: a template never
 *   guesses a tool is safe. Tools added later fall to the base rules; apply
 *   the template again.
 * - `read_access`: an agent's "Read access". Every likely read runs; every
 *   other tool, one added later included, asks first (`*` last).
 * - `full_access`: an agent's "Full access". Every tool runs.
 * A workspace rule still wins over all of them (`resolveEffectiveRule`).
 */
import { inferToolRisk } from '@kortix/shared/tool-risk';
import type { PolicyAction } from './policy';

export const POLICY_SET_TEMPLATES = ['read_only', 'ask_before_writes', 'read_access', 'full_access'] as const;
export type PolicySetTemplate = (typeof POLICY_SET_TEMPLATES)[number];

export function isPolicySetTemplate(value: unknown): value is PolicySetTemplate {
  return (POLICY_SET_TEMPLATES as readonly unknown[]).includes(value);
}

/** Providers whose stored `write` is a fallback, not a fact about the tool. */
const FALLBACK_WRITE_PROVIDERS = new Set(['mcp', 'composio']);

export function likelyToolRisk(provider: string, path: string, risk: string): 'read' | 'write' | 'unknown' {
  if (risk === 'read') return 'read';
  if (risk !== 'write' || !FALLBACK_WRITE_PROVIDERS.has(provider)) return 'write';
  return inferToolRisk(path);
}

export function templatePolicies(
  template: PolicySetTemplate,
  actions: ReadonlyArray<{ path: string; risk: string }>,
  provider = 'mcp',
): Array<{ match: string; action: PolicyAction }> {
  if (template === 'full_access') return [{ match: '*', action: 'always_run' }];
  if (template === 'read_access') {
    // An allow is only as safe as the risk the gateway enforces: the stored
    // risk, never a guess from the tool's name (`findAndReplaceText…` reads as
    // a read). A tool not stored as a read asks.
    return [
      ...actions.filter((a) => a.risk === 'read').map((a) => ({ match: a.path, action: 'always_run' as const })),
      { match: '*', action: 'require_approval' },
    ];
  }
  const action: PolicyAction = template === 'read_only' ? 'block' : 'require_approval';
  return actions
    .filter((a) => likelyToolRisk(provider, a.path, a.risk) !== 'read')
    .map((a) => ({ match: a.path, action }));
}
