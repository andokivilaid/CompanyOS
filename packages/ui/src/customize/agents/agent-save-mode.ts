/**
 * What the agent page's Save does for the person reading it (Drive-style
 * Access Plan A7.2). With `path_access` on, the person's level on the agent's
 * file decides: `manage` saves every change; `write` saves the agent's
 * content (`access.saves`: prompt, model, skills, ...) and sends a change of
 * any other key, a permission line (connectors, secrets, apps, Kortix
 * permissions, approval rules, ...), as a suggestion a person with manage
 * accepts; `read` is view only. With the flag off (`access` absent),
 * `project.agent.write` decides and Save saves.
 */

import { agentConfigHeld, connectorRulesHeld, type AgentConfigAccess, type AgentConfigBlock, type ConfigChangeHeld } from '@kortix/sdk';

export type AgentSaveMode = 'save' | 'suggest';

/** Keys the server owns or that only carry another key's value: never a change the person made. */
const NOT_A_CHANGE = new Set(['file', 'behavior', 'opencode']);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The agent keys `draft` changes against `base`: top-level keys, and the behavior's keys by their own names (`prompt`, `model`). */
export function changedAgentKeys(base: AgentConfigBlock, draft: AgentConfigBlock): string[] {
  const changed = new Set<string>();
  const compare = (a: Record<string, unknown>, b: Record<string, unknown>, skip: ReadonlySet<string>) => {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!skip.has(key) && stable(a[key]) !== stable(b[key])) changed.add(key);
    }
  };
  compare(base as Record<string, unknown>, draft as Record<string, unknown>, NOT_A_CHANGE);
  compare((base.behavior ?? {}) as Record<string, unknown>, (draft.behavior ?? {}) as Record<string, unknown>, new Set());
  return [...changed].sort();
}

/**
 * Save or Suggest for this draft. Manage saves; read suggests every change
 * (AD2: read makes a change request); write saves its keys (`saves`) and
 * suggests the rest. `rulesChanged`: the Kortix rules editor holds a draft
 * too (rules are permission lines). `suggestionOpen`: the person has an open
 * suggestion; every save of theirs joins it (P4.4).
 */
export function agentSaveMode(
  access: AgentConfigAccess | undefined,
  changed: readonly string[],
  rulesChanged: boolean,
  suggestionOpen = false,
): AgentSaveMode {
  if (!access || access.level === 'manage') return 'save';
  if (access.level === 'read' || rulesChanged || suggestionOpen) return 'suggest';
  const saves = new Set(access.saves);
  return changed.some((key) => !saves.has(key)) ? 'suggest' : 'save';
}

/** What one Save did: each part reports its own outcome (A7.7). */
export interface AgentSaveOutcome {
  /** At least one part saved. */
  saved: boolean;
  /** The block went to a person as a suggestion (202). */
  blockHeld: ConfigChangeHeld | null;
  /** The Kortix rules went to a person as a suggestion (202): the rules editor says so itself. */
  rulesHeld: boolean;
  /** A part failed; the parts after it did not run. */
  error: unknown;
}

/**
 * Run the page's two saves in order: the agent block, then the Kortix rules.
 * A held part (202) is an outcome, not a failure: the next part still runs.
 * A failed part stops the rest; what saved before it stays saved and is
 * reported, so the page says both.
 */
export async function saveAgentParts(parts: { block: (() => Promise<void>) | null; rules: (() => Promise<void>) | null }): Promise<AgentSaveOutcome> {
  const outcome: AgentSaveOutcome = { saved: false, blockHeld: null, rulesHeld: false, error: null };
  if (parts.block) {
    try {
      await parts.block();
      outcome.saved = true;
    } catch (e) {
      outcome.blockHeld = agentConfigHeld(e);
      if (!outcome.blockHeld) return { ...outcome, error: e };
    }
  }
  if (parts.rules) {
    try {
      await parts.rules();
      outcome.saved = true;
    } catch (e) {
      outcome.rulesHeld = connectorRulesHeld(e) !== null;
      if (!outcome.rulesHeld) return { ...outcome, error: e };
    }
  }
  return outcome;
}
