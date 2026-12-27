/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a member-tier caller under the fail-closed answer of the agent
 * and skill scope, in a workspace with no grant row
 * (`helpers/member-tier-workspace.ts`). The manifest turns My Kortix on,
 * declares the `writer` agent and the `notes` skill, and imports a file the
 * repository does not hold: the config cannot decide which file belongs to
 * which agent or skill.
 * - The file routes fail closed for a member-tier caller (READER): `GET files`
 *   and `GET detail` list the root manifest alone, and every other file
 *   answers as a missing one. One warn line per request. A manager and the
 *   owner, whom IAM lets use every agent and skill, read every file, with no
 *   warn line.
 * - A route that names an agent asks IAM about that name and reads no config:
 *   it never fails closed. My Kortix, which IAM opens to every member, keeps
 *   its model pin in `GET model-defaults` and in the session snapshot. The pin
 *   of `writer`, which IAM closes to a member-tier caller (PLAIN), is left out.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { accountModelPreferences, projectSessions } from '@kortix/db';
import { db } from '../shared/db';
import { logger } from '../lib/logger';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const MANIFEST = 'builtin_agents:\n  my_kortix: true\ndefault_agent: writer\nagents:\n  writer:\n    prompt_file: agents/writer.md\nskills:\n  notes: skills/notes\nimports:\n  - shared/missing.yaml\n';
const FILES: Record<string, string> = {
  'kortix.yaml': MANIFEST,
  'agents/writer.md': 'You write. Private prompt.\n',
  'skills/notes/SKILL.md': '---\nname: notes\ndescription: Keep notes.\n---\nBody.\n',
  'docs/guide.md': 'A guide.\n',
};
const EVERY_FILE = ['README.md', 'agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'skills/notes/SKILL.md'];
const PIN = 'synthetic/pinned-model';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
const sessionId = crypto.randomUUID();
const restores: Array<() => void> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-fail-closed-http');
  upstream = createLocalGitUpstream('agent-skill-scope-member-fail-closed', FILES);
  w = await memberTierWorkspace('agent-skill-scope-member-fail-closed', upstream.repoUrl);
  await db.insert(accountModelPreferences).values(
    ['mykortix', 'writer'].map((agent) => ({ accountId: w.accountId, scope: 'agent', scopeKey: agent, projectId: w.projectId, model: PIN })),
  );
  // PLAIN's own session: the snapshot's model leg answers as GET model-defaults.
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: 'member-fail-closed', createdBy: w.users.PLAIN, visibility: 'private' });
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
});

/** The warn lines the scope writes, counted from here. */
function scopeWarnings(): () => number {
  const spy = spyOn(logger, 'warn');
  restores.push(() => spy.mockRestore());
  return () => spy.mock.calls.filter((call) => String(call[0]).startsWith('[resource-denier]')).length;
}

const listed = async (who: Who) => {
  const res = await w.jsonAs(who, '/files');
  expect([who, res.status]).toEqual([who, 200]);
  return (res.body as Array<{ path: string }>).map((f) => f.path).sort();
};

describe('a config that cannot decide the scope: the file routes fail closed for a member-tier caller', () => {
  test('GET files, files/content and detail: the root manifest alone is listed and read; every other file answers as a missing one', async () => {
    const warnings = scopeWarnings();
    expect(await listed('READER')).toEqual(['kortix.yaml']);
    for (const path of EVERY_FILE.filter((path) => path !== 'kortix.yaml')) {
      expect([path, await w.jsonAs('READER', `/files/content?path=${path}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    }
    const manifest = await w.jsonAs('READER', '/files/content?path=kortix.yaml');
    expect([manifest.status, manifest.body.content]).toEqual([200, MANIFEST]);
    const detail = await w.jsonAs('READER', '/detail');
    expect([detail.status, (detail.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, ['kortix.yaml']]);
    // One warn line per request: the listing, four reads, the manifest read, the detail.
    expect(warnings()).toBe(7);
  });

  test('a manager and the owner, whom IAM lets use every agent and skill, read every file, with no warn line', async () => {
    const warnings = scopeWarnings();
    for (const who of ['MANAGER', 'OWNER'] as const) {
      expect(await listed(who)).toEqual(EVERY_FILE);
      const writer = await w.jsonAs(who, '/files/content?path=agents/writer.md');
      expect([who, writer.status, writer.body.content]).toEqual([who, 200, FILES['agents/writer.md']]);
    }
    expect(warnings()).toBe(0);
  });
});

describe('a config that cannot decide the scope: a route that names an agent asks IAM about that name', () => {
  test('GET model-defaults: a member-tier caller keeps the pin of My Kortix and does not get the pin of `writer`; managers get both', async () => {
    const warnings = scopeWarnings();
    const plain = await w.jsonAs('PLAIN', '/model-defaults');
    expect([plain.status, plain.body.agentDefaults]).toEqual([200, { mykortix: PIN }]);
    for (const who of ['MANAGER', 'OWNER'] as const) {
      const res = await w.jsonAs(who, '/model-defaults');
      expect([who, res.status, res.body.agentDefaults]).toEqual([who, 200, { mykortix: PIN, writer: PIN }]);
    }
    expect(warnings()).toBe(0);
  });

  test("the session snapshot's model leg answers as GET model-defaults: My Kortix keeps its pin", async () => {
    const warnings = scopeWarnings();
    const snapshot = await w.jsonAs('PLAIN', `/sessions/${sessionId}/snapshot?transcript=0`);
    expect([snapshot.status, snapshot.body.models?.known, snapshot.body.models?.agentDefaults]).toEqual([200, true, { mykortix: PIN }]);
    expect(warnings()).toBe(0);
  });
});
