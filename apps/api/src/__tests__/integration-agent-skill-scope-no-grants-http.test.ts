/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent and skill scope asks IAM's object question in a
 * workspace with no grant rows. IAM closes an agent with no grant row to a
 * member-tier caller (no `project.write`), and leaves a skill with no grant
 * row open (`object_policies`). So such a caller gets no file of the
 * `writer` and `editor` agents: not listed, not read, not in a commit diff or
 * a change request diff, not in `GET detail`, and their config answers as an
 * undeclared agent's. The `notes` skill's files and every other file stay
 * readable. A manager and the owner get every file. A repository with no
 * `kortix.yaml` declares nothing, so a member reads every file there.
 * Every config here decides the scope: no request fails closed, and the scope
 * writes no `[resource-denier]` warn line.
 *
 * PLAIN holds the system project role `member`. READER holds it and a custom
 * project role that adds `project.file.read`. Both are member-tier
 * (`helpers/member-tier-workspace.ts`).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { logger } from '../lib/logger';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace as workspace, type MemberTierWorkspace as Workspace, type Who } from './helpers/member-tier-workspace';

const WRITER = 'You write. Private prompt.\n';
const EDITOR = 'You edit. Private prompt.\n';
const NOTES = '---\nname: notes\ndescription: Keep notes.\n---\nBody.\n';
const MANIFEST = 'default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n';
const FILES: Record<string, string> = {
  'agents/writer.md': WRITER,
  'agents/editor.md': EDITOR,
  'skills/notes/SKILL.md': NOTES,
  'docs/guide.md': 'A guide.\n',
};
const PROMPTS = ['agents/editor.md', 'agents/writer.md'];

let upstream: LocalGitUpstream;
let bare: LocalGitUpstream;
let w: Workspace;
let noManifest: Workspace;
let changeSha = '';
let crId = '';
const warn = spyOn(logger, 'warn');

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-no-grants-http');
  upstream = createLocalGitUpstream('agent-skill-scope-no-grants', { ...FILES, 'kortix.yaml': MANIFEST });
  // Branch `change`: one commit that changes both prompts, the skill and the guide. PLAIN opens its change request: a member reads only its own.
  const work = join(dirname(upstream.repoUrl), 'work-2');
  execFileSync('git', ['clone', '-q', upstream.repoUrl, work], { stdio: 'pipe' });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  git('checkout', '-q', '-b', 'change');
  writeFileSync(join(work, 'agents/writer.md'), `${WRITER}A private change.\n`);
  writeFileSync(join(work, 'agents/editor.md'), `${EDITOR}Another private change.\n`);
  writeFileSync(join(work, 'skills/notes/SKILL.md'), `${NOTES}More notes.\n`);
  writeFileSync(join(work, 'docs/guide.md'), 'A guide.\nA new line.\n');
  git('commit', '-q', '-am', 'change prompts, the skill and the guide');
  changeSha = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'change');
  w = await workspace('agent-skill-scope-no-grants', upstream.repoUrl);
  [{ crId }] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: 1, title: 'Change prompts', baseRef: 'main', headRef: 'change', createdBy: w.users.PLAIN })
    .returning({ crId: changeRequests.crId });
  bare = createLocalGitUpstream('agent-skill-scope-no-grants-bare', FILES);
  noManifest = await workspace('agent-skill-scope-no-grants-bare', bare.repoUrl);
});

// The configs here decide the scope: a request that fails closed writes a warn line, and fails the test.
afterEach(() => {
  expect(warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[resource-denier]'))).toEqual([]);
});

afterAll(async () => {
  warn.mockRestore();
  await w?.remove();
  await noManifest?.remove();
  bare?.remove();
  upstream?.remove();
});

const listed = async (ws: Workspace, who: Who) => {
  const res = await ws.jsonAs(who, '/files');
  expect([who, res.status]).toEqual([who, 200]);
  return (res.body as Array<{ path: string }>).map((f) => f.path).sort();
};

/** The answer for `name`, with the name replaced: a hidden agent must answer exactly as an unknown one. */
const neutral = (body: unknown, name: string) => JSON.parse(JSON.stringify(body).replaceAll(`"${name}"`, '"<name>"').replaceAll(`\\"${name}\\"`, '\\"<name>\\"'));

describe('a workspace with no grant rows: a member-tier caller gets no file of an agent IAM closes to it', () => {
  test('GET files, files/content and detail: the prompt files are not listed and answer as missing files; the open skill and the rest stay readable', async () => {
    const visible = ['README.md', 'docs/guide.md', 'kortix.yaml', 'skills/notes/SKILL.md'];
    expect(await listed(w, 'READER')).toEqual(visible);
    for (const path of PROMPTS) {
      expect([path, await w.jsonAs('READER', `/files/content?path=${path}`)]).toEqual([path, { status: 404, body: { error: 'File not found' } }]);
    }
    const notes = await w.jsonAs('READER', '/files/content?path=skills/notes/SKILL.md');
    expect([notes.status, notes.body.content]).toEqual([200, NOTES]);
    const detail = await w.jsonAs('READER', '/detail');
    expect([detail.status, (detail.body.files as Array<{ path: string }>).map((f) => f.path).sort()]).toEqual([200, visible]);
    expect((detail.body.config.agents as Array<{ name: string }>).map((a) => a.name)).toEqual([]);
    for (const who of ['MANAGER', 'OWNER'] as const) {
      expect(await listed(w, who)).toEqual(['README.md', 'agents/editor.md', 'agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'skills/notes/SKILL.md']);
      const writer = await w.jsonAs(who, '/files/content?path=agents/writer.md');
      expect([who, writer.status, writer.body.content]).toEqual([who, 200, WRITER]);
      const files = ((await w.jsonAs(who, '/detail')).body.files as Array<{ path: string }>).map((f) => f.path);
      expect([who, files]).toEqual([who, expect.arrayContaining(PROMPTS)]);
    }
  });

  test('GET agents/:name/config: a closed agent answers as an undeclared one; a manager and the owner get its prompt', async () => {
    const unknown = await w.jsonAs('PLAIN', '/agents/ghost/config');
    expect([unknown.status, unknown.body.code]).toEqual([404, 'agent_not_found']);
    for (const name of ['writer', 'editor']) {
      const hidden = await w.jsonAs('PLAIN', `/agents/${name}/config`);
      expect([name, hidden.status, neutral(hidden.body, name)]).toEqual([name, 404, neutral(unknown.body, 'ghost')]);
      expect(JSON.stringify(hidden.body)).not.toContain('Private');
    }
    for (const who of ['MANAGER', 'OWNER'] as const) {
      const res = await w.jsonAs(who, '/agents/writer/config');
      expect([who, res.status, res.body.block?.behavior?.prompt]).toEqual([who, 200, WRITER]);
    }
  });

  test("GET commits/:sha/diff: the closed agents' prompt changes are left out; the skill and the guide changes are shown", async () => {
    const plain = await w.jsonAs('PLAIN', `/commits/${changeSha}/diff`);
    expect(plain.status).toBe(200);
    expect(plain.body.patch).toContain('diff --git a/docs/guide.md b/docs/guide.md');
    expect(plain.body.patch).toContain('diff --git a/skills/notes/SKILL.md b/skills/notes/SKILL.md');
    for (const hidden of ['agents/writer.md', 'agents/editor.md', 'private change']) expect([hidden, plain.body.patch.includes(hidden)]).toEqual([hidden, false]);
    for (const who of ['MANAGER', 'OWNER'] as const) {
      const res = await w.jsonAs(who, `/commits/${changeSha}/diff`);
      expect([who, res.body.patch.includes('A private change.'), res.body.patch.includes('Another private change.')]).toEqual([who, true, true]);
    }
  });

  test("GET change-requests/:crId/diff: the closed agents' prompt files are left out, and the counts cover only the files shown", async () => {
    const plain = await w.jsonAs('PLAIN', `/change-requests/${crId}/diff`);
    expect(plain.status).toBe(200);
    expect((plain.body.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(['docs/guide.md', 'skills/notes/SKILL.md']);
    expect([plain.body.files_changed, plain.body.additions, plain.body.deletions]).toEqual([2, 2, 0]);
    expect(plain.body.patch).not.toContain('private change');
    for (const who of ['MANAGER', 'OWNER'] as const) {
      const res = await w.jsonAs(who, `/change-requests/${crId}/diff`);
      expect([who, (res.body.files as Array<{ path: string }>).map((f) => f.path).sort()]).toEqual([who, ['agents/editor.md', 'agents/writer.md', 'docs/guide.md', 'skills/notes/SKILL.md']]);
    }
  });

  test('a repository with no kortix.yaml declares nothing: a member-tier caller reads every file', async () => {
    expect(await listed(noManifest, 'READER')).toEqual(['README.md', 'agents/editor.md', 'agents/writer.md', 'docs/guide.md', 'skills/notes/SKILL.md']);
    const writer = await noManifest.jsonAs('READER', '/files/content?path=agents/writer.md');
    expect([writer.status, writer.body.content]).toEqual([200, WRITER]);
  });
});
