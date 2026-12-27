/**
 * Which config changes run the after-version steps (Drive-style Access Plan
 * A1.6): a path that is no prompt file does; a prompt file does not; an agent
 * file (`agents/<name>.yaml`) does when its connector keys change, because
 * the connector reconcile stores an agent's inline set as `@<agent>`.
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_FILE_STEP_KEYS, changeFeedsVersionSteps, type ChangedFileText } from './config-version-effects';

const FILE = 'agents/sales.yaml';
const block = (lines: string) => `agents:\n  sales:\n    prompt: Sell.\n${lines}`;
const INLINE = '    policy_sets:\n      kortix:\n        policies:\n          - { match: "@agents", action: block }\n';

/** The texts of `FILE` before and after (null: absent; undefined: never read). */
const texts = (before: string | null | undefined, after: string | null): ChangedFileText => (path) => (path === FILE ? { before, after } : undefined);

describe('changeFeedsVersionSteps', () => {
  test('a root file or kortix.yaml feeds the steps; a prompt file or a skill does not (unchanged)', () => {
    expect(changeFeedsVersionSteps(['kortix.yaml'])).toBe(true);
    expect(changeFeedsVersionSteps(['config/agents/sales.yaml'])).toBe(true);
    expect(changeFeedsVersionSteps(['AGENTS.md', 'agents/sales.md', 'skills/x/SKILL.md'])).toBe(false);
  });

  test('an agent file whose connector keys change feeds the steps: an inline set added or edited, a grant, accounts', () => {
    expect([...AGENT_FILE_STEP_KEYS]).toEqual(['connectors', 'policy_sets', 'accounts']);
    expect(changeFeedsVersionSteps([FILE], texts(block(''), block(INLINE)))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(block(INLINE), block(INLINE.replace('block', 'always_run'))))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(block(''), block('    connectors: [gmail]\n')))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(block(''), block('    accounts:\n      gmail:\n        - { account: Inbox }\n')))).toBe(true);
  });

  test('an agent file removed or added with an inline set feeds the steps (its @<agent> row goes or comes)', () => {
    expect(changeFeedsVersionSteps([FILE], texts(block(INLINE), null))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(null, block(INLINE)))).toBe(true);
  });

  test('a prompt-only edit of an agent file still skips the steps, with or without connector keys beside it', () => {
    expect(changeFeedsVersionSteps([FILE], texts(block(''), block('').replace('Sell.', 'Sell more.')))).toBe(false);
    expect(changeFeedsVersionSteps([FILE], texts(block(INLINE), block(INLINE).replace('Sell.', 'Sell more.')))).toBe(false);
    // An agent with no connector key, added or removed: nothing for the reconcile to store.
    expect(changeFeedsVersionSteps([FILE], texts(null, block('')))).toBe(false);
    // Formatting is no change.
    expect(changeFeedsVersionSteps([FILE], texts(block(INLINE), block('    policy_sets: { kortix: { policies: [{ action: block, match: "@agents" }] } }\n')))).toBe(false);
  });

  test('fail toward running the steps: no texts, a side never read, a side that does not parse, a collection in the file', () => {
    expect(changeFeedsVersionSteps([FILE])).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(undefined, block('')))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(block(''), 'agents: [\n'))).toBe(true);
    expect(changeFeedsVersionSteps([FILE], texts(block(''), `${block('')}connectors:\n  - slug: x\n    provider: mcp\n`))).toBe(true);
  });
});
