/**
 * Characterization pins for `denierFromConfig` (KRTX-1499).
 *
 * Only the PURE core (`buildResourceDenier`, `unit-resource-denier.test.ts`)
 * was pinned before; the DB-backed wrapper that maps a loaded config to agent
 * names / skill slugs and asks IAM for each type's object rule
 * (`objectRuleFor`) had no test. These pins capture the wrapper's contract:
 * the id mapping (agent → `name`, skill → directory slug), the request's own
 * actor passed to IAM, one rule per type, and the denier they build. The IAM
 * collaborator is stubbed with `mock.module` — this pins the wrapper's
 * wiring, not the engine.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ProjectConfigSummary } from '../git/types';
import * as realIam from '../../iam';
import type { Actor } from '../../iam/actor';

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PROJECT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

let accessibleByType: Record<string, string[]> = {};
/** The types whose stubbed rule passes every object, as IAM's `everyUsable` promises. */
let everyUsableTypes: string[] = [];
const ruleCalls: Array<{ actor: Actor; projectId: string; type: string }> = [];
const usableCalls: Array<{ type: string; id: string }> = [];

// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub
// that omits a name breaks every other importer in this file's graph
// (scope-push.test.ts idiom).
mock.module('../../iam', () => ({
  ...realIam,
  objectRuleFor: async (actor: Actor, projectId: string, type: string) => {
    ruleCalls.push({ actor, projectId, type });
    return {
      usable: (id: string) => {
        usableCalls.push({ type, id });
        return everyUsableTypes.includes(type) || (accessibleByType[type] ?? []).includes(id);
      },
      everyUsable: everyUsableTypes.includes(type),
    };
  },
}));

const { denierFromConfig } = await import('./project-resources');

const CONFIG = {
  is_kortix_repo: true,
  signals: {},
  manifest_raw: null,
  manifest: {},
  env: { required: [], optional: [] },
  open_code_raw: null,
  open_code_default_agent: null,
  agent_discovery: 'opencode',
  agents: [
    { name: 'release-bot', path: '.opencode/agent/release-bot.md', description: null, mode: null, source: 'opencode' },
    { name: 'free-bot', path: '.opencode/agent/free-bot.md', description: null, mode: null, source: 'opencode' },
    // A kortix.yaml (manifest-declared) agent has no prompt file of its own: it denies only the
    // files a legacy OpenCode folder can hold its prompt in.
    { name: 'manifest-bot', path: 'kortix.yaml#agents.manifest-bot', description: null, mode: null, source: 'kortix.yaml' },
  ],
  skills: [
    { name: 'Lead Research', path: '.opencode/skills/lead-research/SKILL.md', description: null },
    { name: 'Open Skill', path: '.opencode/skills/open-skill/SKILL.md', description: null },
  ],
  commands: [],
} as unknown as ProjectConfigSummary;

/** The request's actor: a service account bearer, which IAM must see as one (never re-derived from a user id). */
const ACTOR: Actor = { userId: USER, accountId: ACCOUNT, credential: { kind: 'service_account', serviceAccountId: USER }, ctx: {} };
/** The project row the request loaded: `path_access` off, so the scope is IAM's alone. */
const ROW = { projectId: PROJECT, accountId: ACCOUNT, metadata: {}, manifestPath: null, defaultBranch: 'main' } as unknown as Parameters<typeof denierFromConfig>[1]['row'];
const CTX = { actor: ACTOR, projectId: PROJECT, row: ROW };

/** The files the default legacy OpenCode folders can hold the prompt of the agent `name` in. */
const legacyFolderFiles = (name: string) => [
  `harnesses/opencode/agents/${name}.md`,
  `harnesses/opencode/agent/${name}.md`,
  `.kortix/opencode/agents/${name}.md`,
  `.kortix/opencode/agent/${name}.md`,
];

beforeEach(() => {
  accessibleByType = {};
  everyUsableTypes = [];
  ruleCalls.length = 0;
  usableCalls.length = 0;
});

describe('denierFromConfig — the DB-backed wrapper', () => {
  test("asks IAM for each type's rule once, with the request's own actor, and each declared object by its grant id", async () => {
    accessibleByType = { agent: ['release-bot', 'free-bot', 'manifest-bot'], skill: ['lead-research', 'open-skill'] };
    await denierFromConfig(CONFIG, CTX);
    expect(ruleCalls).toEqual([
      { actor: ACTOR, projectId: PROJECT, type: 'agent' },
      { actor: ACTOR, projectId: PROJECT, type: 'skill' },
    ]);
    expect(usableCalls).toEqual([
      { type: 'agent', id: 'release-bot' },
      { type: 'agent', id: 'free-bot' },
      { type: 'agent', id: 'manifest-bot' },
      // Skills map to their directory slug, never the display name.
      { type: 'skill', id: 'lead-research' },
      { type: 'skill', id: 'open-skill' },
    ]);
  });

  test('everything accessible → null (the caller skips filtering)', async () => {
    accessibleByType = { agent: ['release-bot', 'free-bot', 'manifest-bot'], skill: ['lead-research', 'open-skill'] };
    expect(await denierFromConfig(CONFIG, CTX)).toBeNull();
  });

  test('denies the files of the agents/skills the member cannot access', async () => {
    accessibleByType = { agent: ['free-bot'], skill: ['open-skill'] };
    const denier = await denierFromConfig(CONFIG, CTX);
    expect(denier).not.toBeNull();
    expect(denier!.denied).toEqual([
      '.opencode/agent/release-bot.md',
      // Every file a legacy OpenCode folder can hold a denied agent's prompt in, whether it exists or not.
      ...legacyFolderFiles('release-bot'),
      ...legacyFolderFiles('manifest-bot'),
      // The whole skill directory, matched with a trailing slash.
      '.opencode/skills/lead-research/',
    ]);
    expect(denier!.isDenied('.opencode/agent/release-bot.md')).toBe(true);
    expect(denier!.isDenied('.opencode/agent/free-bot.md')).toBe(false);
    expect(denier!.isDenied('.opencode/skills/lead-research/SKILL.md')).toBe(true);
    expect(denier!.isDenied('.opencode/skills/open-skill/SKILL.md')).toBe(false);
    expect(denier!.isDenied('harnesses/opencode/agents/manifest-bot.md')).toBe(true);
    expect(denier!.isDenied('harnesses/opencode/agents/free-bot.md')).toBe(false);
    // The manifest agent's block lives in the shared manifest, which stays readable.
    expect(denier!.isDenied('kortix.yaml')).toBe(false);
  });

  test('one rule that passes every object does not end the scope: the other type keeps its denied files', async () => {
    accessibleByType = { agent: ['free-bot', 'manifest-bot'], skill: ['open-skill'] };
    everyUsableTypes = ['agent'];
    expect((await denierFromConfig(CONFIG, CTX))?.denied).toEqual(['.opencode/skills/lead-research/']);
    everyUsableTypes = ['skill'];
    expect((await denierFromConfig(CONFIG, CTX))?.denied).toEqual([
      '.opencode/agent/release-bot.md',
      ...legacyFolderFiles('release-bot'),
    ]);
  });

  test('both rules pass every object: no object is asked about, and nothing is denied', async () => {
    everyUsableTypes = ['agent', 'skill'];
    expect(await denierFromConfig(CONFIG, CTX)).toBeNull();
    expect(usableCalls).toEqual([]);
  });

  test('a subtree containing a denied resource is refused', async () => {
    accessibleByType = { agent: ['free-bot', 'manifest-bot'], skill: ['open-skill'] };
    const denier = await denierFromConfig(CONFIG, CTX);
    expect(denier!.containsDenied('.opencode/agent')).toBe(true);
    expect(denier!.containsDenied('.opencode/skills/lead-research')).toBe(true);
    expect(denier!.containsDenied('.opencode/skills/open-skill')).toBe(false);
    expect(denier!.containsDenied('')).toBe(true);
  });
});
