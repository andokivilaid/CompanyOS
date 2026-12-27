/**
 * A renamed platform tool keeps the rules a person set on it: Kortix
 * Toolbox's `search` became `web_search`, and a Block on `search` still blocks.
 */
import { expect, test } from 'bun:test';
import { withPlatformConnectors } from './sync';

test('a Kortix Toolbox rule on `search` applies to `web_search`, in its rules and its rule sets', () => {
  const declared = withPlatformConnectors([]).find((spec) => spec.slug === 'kortix_toolbox')!;
  const own = {
    ...declared,
    policies: [{ match: 'search', action: 'block' as const }, { match: 'call_tool', action: 'require_approval' as const }],
    policySets: [{ name: 'careful', description: null, policies: [{ match: 'search', action: 'require_approval' as const }] }],
  };
  const toolbox = withPlatformConnectors([own]).find((spec) => spec.slug === 'kortix_toolbox')!;
  expect(toolbox.policies.map((rule) => rule.match)).toEqual(['web_search', 'call_tool']);
  expect(toolbox.policySets?.[0]?.policies.map((rule) => rule.match)).toEqual(['web_search']);
});

test('`scrape` became `scrape_webpage`: its rules follow', () => {
  const declared = withPlatformConnectors([]).find((spec) => spec.slug === 'kortix_toolbox')!;
  const own = { ...declared, policies: [{ match: 'scrape', action: 'block' as const }] };
  const toolbox = withPlatformConnectors([own]).find((spec) => spec.slug === 'kortix_toolbox')!;
  expect(toolbox.policies.map((rule) => [rule.match, rule.action])).toEqual([['scrape_webpage', 'block']]);
});
