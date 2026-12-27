/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent editor reads an agent's prompt file only when the
 * caller's file scope does not hide it, so an agent the caller may open does
 * not serve another agent's or a skill's file. For a member-tier caller
 * (`helpers/member-tier-workspace.ts`), IAM closes `editor` (no grant row)
 * and the skill `notes` (granted to the manager). WRITER holds a grant on
 * `scout`, whose `prompt_file` is the `notes` skill's SKILL.md, on `courier`,
 * whose `prompt_file` is `editor`'s prompt file, on `ghost`, whose prompt
 * file is missing, and on `helper`, whose prompt file is its own.
 * - `GET agents/:name/config`: scout and courier answer as ghost does, as
 *   for a missing prompt file. helper's prompt is served. The owner reads
 *   scout's prompt.
 * - `PUT agents/scout/config` from WRITER: a prompt answers 404 `File not
 *   found` whatever its text, also the hidden file's own text, and nothing is
 *   written. A write without a prompt answers no prompt.
 * - A database error while the file scope is read: `GET` and `PUT` answer the
 *   generic 500, which holds no part of the statement, and serve no prompt.
 * - `hash-bot`, closed to the member tier, has the prompt file
 *   `agents/s#1.md`: a path with `#` is a file, so the file routes hide it from
 *   READER as a missing file. The owner reads it.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { upsertResourceGrant } from '../iam/resource-grants';
import { clearAuthorizeCaches } from '../iam/authorize';
import * as projectResources from '../projects/lib/project-resources';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace, type Who } from './helpers/member-tier-workspace';

const NOTES_SKILL = '---\nname: notes\ndescription: The notes skill.\n---\nPrivate notes body.\n';
const EDITOR_PROMPT = 'You edit. Private prompt.\n';
const HELPER_PROMPT = 'You help.\n';
const HASH_PROMPT = 'You hash. Private prompt.\n';
const FILES: Record<string, string> = {
  'kortix.yaml': [
    'default_agent: helper',
    'agents:',
    '  helper:\n    prompt_file: agents/helper.md',
    '  scout:\n    prompt_file: skills/notes/SKILL.md',
    '  courier:\n    prompt_file: agents/editor.md',
    '  ghost:\n    prompt_file: agents/ghost.md',
    '  editor:\n    prompt_file: agents/editor.md',
    '  hash-bot:\n    prompt_file: agents/s#1.md',
    'skills:\n  notes: skills/notes',
    '',
  ].join('\n'),
  'agents/helper.md': HELPER_PROMPT,
  'agents/editor.md': EDITOR_PROMPT,
  'agents/s#1.md': HASH_PROMPT,
  'agents/README.md': 'No agent owns this file.\n',
  'skills/notes/SKILL.md': NOTES_SKILL,
};

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-prompt-file-http');
  // The agent write commits the manifest with the git CLI to the local bare upstream, no token.
  process.env.KORTIX_LOCAL_DEV = '1';
  upstream = createLocalGitUpstream('agent-skill-scope-prompt-file', FILES);
  w = await memberTierWorkspace('agent-skill-scope-prompt-file', upstream.repoUrl);
  const grant = (resourceType: 'agent' | 'skill', resourceId: string, who: Who) =>
    upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: w.users[who], grantedBy: w.users.OWNER });
  await grant('skill', 'notes', 'MANAGER');
  for (const agent of ['helper', 'scout', 'courier', 'ghost']) await grant('agent', agent, 'WRITER');
  clearAuthorizeCaches();
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
});

/** The body with the agent's name and its prompt file's path replaced: a hidden prompt file must read as a missing one. */
const neutral = (body: unknown, name: string, path: string) =>
  JSON.parse(JSON.stringify(body).replaceAll(path, '<file>').replaceAll(`"${name}"`, '"<name>"'));

describe('an agent the caller may open does not serve a prompt file the caller may not read', () => {
  test('GET agents/:name/config: a prompt file of a skill or an agent IAM closes to a member-tier caller answers as a missing prompt file; the owner reads it', async () => {
    const config = (who: Who, name: string) => w.jsonAs(who, `/agents/${name}/config`);
    const missing = await config('WRITER', 'ghost');
    expect([missing.status, missing.body.block?.file, missing.body.block?.behavior?.prompt]).toEqual([200, 'agents/ghost.md', undefined]);
    for (const [name, path] of [['scout', 'skills/notes/SKILL.md'], ['courier', 'agents/editor.md']] as const) {
      const hidden = await config('WRITER', name);
      expect([name, hidden.status]).toEqual([name, 200]);
      expect(neutral(hidden.body, name, path)).toEqual(neutral(missing.body, 'ghost', 'agents/ghost.md'));
      expect(JSON.stringify(hidden.body)).not.toContain('Private');
    }
    expect((await config('WRITER', 'helper')).body.block.behavior.prompt).toBe(HELPER_PROMPT);
    expect((await config('OWNER', 'scout')).body.block.behavior.prompt).toBe(NOTES_SKILL);
    expect((await config('OWNER', 'courier')).body.block.behavior.prompt).toBe(EDITOR_PROMPT);
  });

  test('PUT agents/scout/config: a prompt answers 404 File not found whatever its text, and nothing is written; a write without a prompt answers no prompt', async () => {
    const put = (body: Record<string, unknown>) => w.send('WRITER', 'PUT', '/agents/scout/config', body);
    const before = upstream.tip();
    for (const prompt of [NOTES_SKILL, 'Other text.\n']) {
      const refused = await put({ behavior: { prompt } });
      expect([prompt, refused.status, refused.body]).toEqual([prompt, 404, { error: 'File not found' }]);
    }
    expect(upstream.tip()).toBe(before);
    const written = await put({});
    expect([written.status, written.body.ok, written.body.block?.file, written.body.block?.behavior?.prompt]).toEqual([200, true, 'skills/notes/SKILL.md', undefined]);
    expect(JSON.stringify(written.body)).not.toContain('Private');
    expect((await w.jsonAs('OWNER', '/agents/scout/config')).body.block.behavior.prompt).toBe(NOTES_SKILL);
  });

  test('a database error while the file scope is read: GET and PUT agents/helper/config answer the generic 500, without the statement and without the prompt', async () => {
    const statement = 'select "synthetic_column" from synthetic_scope_table';
    const failure = Object.assign(new Error(statement), { name: 'PostgresError', code: '57P01', severity: 'FATAL' });
    const scopeRead = spyOn(projectResources, 'resourceDenierAtRef').mockRejectedValue(failure);
    try {
      const read = await w.jsonAs('WRITER', '/agents/helper/config');
      const write = await w.send('WRITER', 'PUT', '/agents/helper/config', {});
      for (const [route, res] of [['GET', read], ['PUT', write]] as const) {
        expect([route, res.status, res.body]).toEqual([route, 500, { error: true, message: 'Internal server error', status: 500 }]);
      }
      expect(scopeRead).toHaveBeenCalledTimes(2);
    } finally {
      scopeRead.mockRestore();
    }
    expect((await w.jsonAs('WRITER', '/agents/helper/config')).body.block.behavior.prompt).toBe(HELPER_PROMPT);
  });
});

describe('a prompt file whose path holds `#` is the file git reads (Strix review 8)', () => {
  test('files/content, files/raw and the folder listing answer `agents/s#1.md`, the prompt file of `hash-bot`, an agent IAM closes, as a missing file to READER; the owner reads it', async () => {
    const path = encodeURIComponent('agents/s#1.md');
    for (const route of [`/files/content?path=${path}`, `/files/raw?path=${path}`]) {
      const hidden = await w.jsonAs('READER', route);
      expect([route, hidden.status, hidden.body]).toEqual([route, 404, { error: 'File not found' }]);
    }
    const listing = await w.jsonAs('READER', '/files?depth=1&path=agents');
    // Every agent is closed to READER: its listing holds the one file no agent owns.
    expect([listing.status, listing.body.entries.map((entry: { path: string }) => entry.path)]).toEqual([200, ['agents/README.md']]);
    const owner = await w.jsonAs('OWNER', `/files/content?path=${path}`);
    expect([owner.status, owner.body.content]).toEqual([200, HASH_PROMPT]);
  });
});
