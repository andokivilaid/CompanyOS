import { describe, expect, test } from 'bun:test';

import { availableMentionCategories, parseMentionQuery } from './mention-categories';
import { matchRank } from './mention-match';
import { type BuildMentionSectionsInput, buildMentionSections } from './menu-items';

const all = availableMentionCategories({ space: false, drive: true, project: true, goals: true });
const german = (id: string) => (id === 'artifacts' ? 'Artefakte' : id);

describe('a category answers to the words people type', () => {
  test.each([
    ['artifact:kortix-', 'artifacts', 'kortix-'],
    ['artefacts:q3', 'artifacts', 'q3'],
    ['Artefakte:q3', 'artifacts', 'q3'],
    ['skill:', 'skills', ''],
    ['skills;land', 'skills', 'land'],
    ['pr:12', 'review', '12'],
    ['person:ana', 'people', 'ana'],
  ])('@%s', (typed, category, rest) => {
    expect(parseMentionQuery(typed, all, german)).toEqual({ category, rest } as never);
  });

  test('its name alone opens it; a longer word is a search', () => {
    expect(parseMentionQuery('artifact', all)).toEqual({ category: 'artifacts', rest: '', word: 'artifact' });
    expect(parseMentionQuery('skillful', all).category).toBeNull();
    expect(parseMentionQuery('pr', all).category).toBeNull();
  });

  test('a category this composer lacks is a plain search', () => {
    expect(parseMentionQuery('goal:x', ['files']).category).toBeNull();
  });
});

test('names match across spaces, hyphens and a half-typed separator', () => {
  expect(matchRank('Kortix landing page', 'kortix-')).toBe(1);
  expect(matchRank('Kortix landing page', 'kortix-landing')).toBe(1);
  expect(matchRank('Q3 report', 'q3_report')).toBe(0);
  expect(matchRank('The Kortix page', 'kortix')).toBe(2);
  expect(matchRank('Page for kortix', 'kortix-page')).toBe(4);
  expect(matchRank('kortix-slides', 'kortix-de')).toBeNull();
  expect(matchRank('Billing', 'kortix')).toBeNull();
});

describe('order of the rows', () => {
  const base: BuildMentionSectionsInput = {
    agents: [], sessions: [], currentSessionId: undefined, categories: all, ownHeading: 'This agent', query: '',
    files: ['kortix.yaml'],
    artifacts: [{ title: 'Kortix pricing', path: 'a/pricing' }, { title: 'Kortix landing', path: 'a/landing' }],
    skills: [{ name: 'kortix-design' }, { name: 'review' }],
  };
  const own = (kind: string, value: string) => kind === 'artifact' && value === 'a/landing';
  const rows = (input: Partial<BuildMentionSectionsInput>) =>
    buildMentionSections({ ...base, ...input }).map((s) => [s.heading, ...s.items.map((row) => row.label)]);

  test("the agent's own work leads, and a config file comes after the work", () => {
    expect(rows({ query: 'kortix', isOwn: own })).toEqual([
      ['This agent', 'Kortix landing'],
      ['artifacts', 'Kortix pricing'],
      ['skills', 'kortix-design'],
      ['Files', 'kortix.yaml'],
    ]);
  });

  test('a file whose name is typed still comes first', () => {
    expect(rows({ query: 'kortix.yaml', files: ['kortix.yaml', 'docs/a.md'] })[0]).toEqual(['Files', 'kortix.yaml']);
  });

  test('inside a category too, and rows are numbered as drawn', () => {
    const sections = buildMentionSections({ ...base, scope: 'artifacts', isOwn: own });
    expect(sections.flatMap((s) => s.items.map((row) => [row.index, row.label]))).toEqual([[0, 'Kortix landing'], [1, 'Kortix pricing']]);
  });

  test('own work is never cut by the row limit', () => {
    const artifacts = Array.from({ length: 30 }, (_, i) => ({ title: `Kortix ${i}`, path: `p/${i}` }));
    expect(rows({ query: 'kortix', artifacts, isOwn: (_, value) => value === 'p/29' })[0]).toEqual(['This agent', 'Kortix 29']);
  });

  test('a skill named like a category stays reachable', () => {
    expect(rows({ query: '', scope: 'review', word: 'review', changeRequests: [{ number: 1, title: 'Fix' }] })).toEqual([
      ['review', 'Fix'],
      ['skills', 'review'],
    ]);
  });
});
