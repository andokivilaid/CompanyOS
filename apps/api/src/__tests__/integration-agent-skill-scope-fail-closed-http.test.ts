/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the agent and skill scope fails closed. When the scope applies to
 * the caller and a config the decision needs cannot be read, the file routes
 * hide every path but the root manifest (`kortix.yaml`). The routes that name
 * an agent or a skill ask IAM about that name and read no config, so they
 * never fail closed. An agent's prompt file is a file: the agent editor reads
 * it only when the file scope does not hide it. The workspace: `helpers/agent-skill-scope-workspace.ts`
 * (OUT is scoped out of the `writer` agent and the `notes` skill).
 * - The config at a version cannot be read: no file at that version but the
 *   manifest is listed, found or read, and a change request diff names only
 *   the manifest. One warn line per request.
 * - The parent of a commit cannot be read: the commit's diff names only the manifest.
 * - More versions than one request may read: every path but the manifest is denied.
 * - The head config cannot be read (no saved summary, and the store, the
 *   manifest read, or the read of the last manifest that parses fails): no
 *   file but the manifest is listed, read, archived or written, and `GET
 *   detail` lists only the manifest. The agent and the skill IAM closes to OUT
 *   answer as undeclared ones; My Kortix and the agents and skills IAM opens
 *   to OUT stay readable, with no warn line. The config of an agent IAM opens
 *   to OUT answers with no prompt, as for a missing prompt file, and one warn
 *   line; once the config reads, the prompt is back.
 * - The owner, who is not scoped, gets the same answers with the same broken
 *   config as with a readable one.
 * - A readable config gives the scoped answers it gave before.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { actorForUser } from '../iam/actor';
import { WRITER_PROMPT, scopedProject, scopedWorkspace, type ScopedProject, type ScopedWorkspace, type Who } from './helpers/agent-skill-scope-workspace';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const configSummary = await import('../projects/config-summary/service');
const configSource = await import('../projects/config-source');
const resourceConfigAt = await import('../projects/lib/resource-config-at');
const commits = await import('../projects/git/commits');
const { resourceDenierAtRef } = await import('../projects/lib/project-resources');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { logger } = await import('../lib/logger');

let w: ScopedWorkspace;
let crId: string;
/** A project whose manifest turns My Kortix on, with OUT scoped out of `writer`. */
let mk: ScopedProject;
let mkUpstream: LocalGitUpstream;
const restores: Array<() => void> = [];
const restoreAll = () => {
  while (restores.length) restores.pop()!();
};

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-fail-closed-http');
  w = await scopedWorkspace('agent-skill-scope-fail-closed');
  // An open change request of `main` into `old`: the head commit's changes.
  [{ crId }] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number: 1, title: 'Move writer and notes', baseRef: 'old', headRef: 'main', createdBy: crypto.randomUUID() })
    .returning({ crId: changeRequests.crId });
  mkUpstream = createLocalGitUpstream('agent-skill-scope-fail-closed-mk', {
    'kortix.yaml': 'builtin_agents:\n  my_kortix: true\ndefault_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\n',
    'agents/writer.md': 'You write.\n',
    'agents/editor.md': 'You edit.\n',
  });
  mk = await scopedProject('agent-skill-scope-fail-closed-mk', mkUpstream.repoUrl, [['agent', 'writer']]);
});

afterEach(restoreAll);

afterAll(async () => {
  await w?.remove();
  await mk?.remove();
  mkUpstream?.remove();
});

/** Every config read at a version (a commit, a branch other than the default) fails. */
function versionConfigFails(): void {
  const spy = spyOn(resourceConfigAt, 'declaredResourcesAt').mockRejectedValue(new Error('synthetic version config outage'));
  restores.push(() => spy.mockRestore());
}

/** No saved config summary serves the head: the scope reads it from the store, as after a push. */
function noSavedSummary(): void {
  const spy = spyOn(configSummary, 'savedProjectConfig').mockResolvedValue(null);
  restores.push(() => spy.mockRestore());
}

/** No saved summary, and every config store reader of the request answers through `override`. */
function headReader(override: Partial<Record<'readManifestFile' | 'readServedManifest', (...args: unknown[]) => Promise<unknown>>>): void {
  noSavedSummary();
  const real = configSource.configReaderAt;
  const spy = spyOn(configSource, 'configReaderAt').mockImplementation((async (...args: Parameters<typeof real>) => {
    const reader = await real(...args);
    return new Proxy(reader, {
      get(target, prop, receiver) {
        const replaced = override[prop as keyof typeof override];
        if (replaced) return (...callArgs: unknown[]) => replaced.call(target, ...callArgs);
        return Reflect.get(target, prop, receiver);
      },
    });
  }) as typeof real);
  restores.push(() => spy.mockRestore());
}

/** The head manifest read fails in the store (a fetch error, a timeout, a file over the byte limit). */
function headManifestReadFails(): void {
  headReader({ readManifestFile: async () => { throw new Error('synthetic manifest fetch outage'); } });
}

/** The head manifest is not YAML, and the read of the last version that parses fails. */
function headManifestDoesNotParse(): void {
  headReader({
    async readManifestFile(this: Awaited<ReturnType<typeof configSource.configReaderAt>>, ...args: unknown[]) {
      const found = await this.readManifestFile(...(args as Parameters<typeof this.readManifestFile>));
      return found && { ...found, content: 'agents: [unclosed\n', rootContent: 'agents: [unclosed\n', imports: undefined };
    },
    readServedManifest: async () => { throw new Error('synthetic last good manifest outage'); },
  });
}

/** The head config store cannot be opened (a credential or connection failure). */
function headStoreFails(): void {
  noSavedSummary();
  const spy = spyOn(configSource, 'configReaderAt').mockRejectedValue(new Error('synthetic config store outage'));
  restores.push(() => spy.mockRestore());
}

/** The warn lines the scope writes, counted from here. */
function scopeWarnings(): () => number {
  const spy = spyOn(logger, 'warn');
  restores.push(() => spy.mockRestore());
  return () => spy.mock.calls.filter((call) => String(call[0]).startsWith('[resource-denier]')).length;
}

const listed = async (who: Who, query = '') => {
  const res = await w.jsonAs(who, `/files${query}`);
  expect(res.status).toBe(200);
  return (res.body as Array<{ path: string }>).map((f) => f.path).sort();
};

/** A patch of the head commit that a scope failing closed leaves: the manifest's change alone. */
function expectManifestOnly(patch: string): void {
  expect(patch.match(/^diff --git .*$/gm)).toEqual(['diff --git a/kortix.yaml b/kortix.yaml']);
  expect(patch).toContain('+  pdf: skills/pdf');
}

const OLD_FILES = ['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml', 'lib/skills/notes/SKILL.md', 'prompts/writer.md'];
const HEAD_FILES = ['README.md', 'agents/editor.md', 'agents/writer.md', 'docs/guide.md', 'kortix.yaml', 'skills/notes/SKILL.md', 'skills/pdf/SKILL.md'];

describe('a readable config', () => {
  test('a scoped-out member gets the scoped answers: the hidden files at the version and at the head are left out', async () => {
    expect(await listed('OUT', '?ref=old')).toEqual(['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml']);
    expect(await listed('OUT')).toEqual(['README.md', 'agents/editor.md', 'docs/guide.md', 'kortix.yaml', 'skills/pdf/SKILL.md']);
    expect((await w.jsonAs('OUT', '/files/content?path=prompts/writer.md&ref=old')).status).toBe(404);
    expect((await w.jsonAs('OUT', '/files/content?path=docs/guide.md&ref=old')).status).toBe(200);
    expect((await w.jsonAs('OUT', '/agents/editor/config')).status).toBe(200);
  });
});

describe('the config at a version cannot be read', () => {
  test('a scoped-out member gets no file at that version but the manifest: not listed, not found, not read', async () => {
    versionConfigFails();
    const warnings = scopeWarnings();
    expect(await listed('OUT', '?ref=old')).toEqual(['kortix.yaml']);
    const folder = await w.jsonAs('OUT', '/files?ref=old&depth=1&path=prompts');
    expect([folder.status, folder.body.entries]).toEqual([200, []]);
    for (const path of ['prompts/writer.md', 'lib/skills/notes/SKILL.md', 'docs/guide.md']) {
      const res = await w.jsonAs('OUT', `/files/content?path=${path}&ref=old`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    const search = await w.jsonAs('OUT', '/files/search?q=writer&ref=old');
    expect([search.status, search.body.results]).toEqual([200, []]);
    // One warn line per request: six requests.
    expect(warnings()).toBe(6);
  });

  test("a commit's diff whose two config reads fail names only the manifest and logs one warn line", async () => {
    versionConfigFails();
    const warnings = scopeWarnings();
    const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
    expect(res.status).toBe(200);
    expectManifestOnly(res.body.patch);
    expect(warnings()).toBe(1);
  });

  test("a change request diff names only the manifest, and its counts are the manifest's", async () => {
    versionConfigFails();
    const warnings = scopeWarnings();
    const res = await w.jsonAs('OUT', `/change-requests/${crId}/diff`);
    expect(res.status).toBe(200);
    expectManifestOnly(res.body.patch);
    const files = (res.body.files as Array<{ path: string }>).map((f) => f.path);
    expect([files, res.body.files_changed, res.body.additions, res.body.deletions]).toEqual([['kortix.yaml'], 1, 3, 2]);
    expect(warnings()).toBe(1);
  });

  test('the owner, who is not scoped, gets every file at the version and the whole change request diff', async () => {
    versionConfigFails();
    expect(await listed('OWNER', '?ref=old')).toEqual(OLD_FILES);
    const res = await w.jsonAs('OWNER', '/files/content?path=prompts/writer.md&ref=old');
    expect([res.status, res.body.content]).toEqual([200, 'You write. Old private prompt.\n']);
    const diff = await w.jsonAs('OWNER', `/change-requests/${crId}/diff`);
    expect([diff.body.files_changed, diff.body.additions, diff.body.deletions]).toEqual([5, 10, 2]);
  });
});

describe('the parent of a commit cannot be read', () => {
  test("a scoped-out member's commit diff names only the manifest", async () => {
    const spy = spyOn(commits, 'commitParents').mockRejectedValue(new Error('synthetic parent read outage'));
    restores.push(() => spy.mockRestore());
    const res = await w.jsonAs('OUT', `/commits/${w.headSha}/diff`);
    expect(res.status).toBe(200);
    expectManifestOnly(res.body.patch);
  });
});

describe('more versions than one request may read', () => {
  test('a scoped-out member is denied every path but the manifest, with one warn line', async () => {
    const row = (await loadProjectRow(w.projectId))!;
    const warnings = scopeWarnings();
    const denier = await resourceDenierAtRef({ actor: actorForUser(w.users.OUT, w.accountId), projectId: w.projectId, row }, async () => ['old', 'swap', 'odd', 'drop']);
    expect(['docs/guide.md', 'README.md', 'kortix.yaml'].map((path) => denier?.isDenied(path))).toEqual([true, true, false]);
    expect(warnings()).toBe(1);
  });
});

describe('the head config cannot be read', () => {
  const noFile = async (fail: () => void) => {
    fail();
    const warnings = scopeWarnings();
    expect(await listed('OUT')).toEqual(['kortix.yaml']);
    for (const path of ['agents/writer.md', 'skills/notes/SKILL.md', 'docs/guide.md']) {
      const res = await w.jsonAs('OUT', `/files/content?path=${path}`);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'File not found' }]);
    }
    const archive = await w.as('OUT', '/files/archive?path=docs');
    expect(archive.status).toBe(403);
    await archive.arrayBuffer();
    // One warn line per request: five requests.
    expect(warnings()).toBe(5);
  };

  test('the manifest read fails: a scoped-out member gets no file but the manifest, not listed, not read, not archived', async () => {
    await noFile(headManifestReadFails);
  });

  test('the manifest does not parse and the last version that parses cannot be read: a scoped-out member gets no file', async () => {
    await noFile(headManifestDoesNotParse);
  });

  test('the config store cannot be opened: a scoped-out member gets no file', async () => {
    await noFile(headStoreFails);
  });

  test('GET detail lists only the manifest to a scoped-out member, and every file to the owner', async () => {
    headManifestReadFails();
    const warnings = scopeWarnings();
    const out = await w.jsonAs('OUT', '/detail');
    expect([out.status, (out.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, ['kortix.yaml']]);
    expect(warnings()).toBe(1);
    const owner = await w.jsonAs('OWNER', '/detail');
    expect((owner.body.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(HEAD_FILES);
  });

  test('a route that names an agent or a skill asks IAM about that name: the agent and the skill IAM closes to OUT answer as undeclared ones, the others answer, and no warn line is written', async () => {
    headManifestReadFails();
    const warnings = scopeWarnings();
    const writer = await w.jsonAs('OUT', '/agents/writer/config');
    expect([writer.status, writer.body.code]).toEqual([404, 'agent_not_found']);
    const catalog = await w.jsonAs('OUT', '/capabilities');
    expect(catalog.status).toBe(200);
    expect((catalog.body.skills as Array<{ group: string; id: string }>).filter((s) => s.group === 'project').map((s) => s.id)).toEqual(['pdf']);
    expect(warnings()).toBe(0);
  });

  test("the config of an agent IAM opens to OUT answers with no prompt, as for a missing prompt file, and one warn line: the prompt file is the file scope's to decide; once the config reads, the prompt is back", async () => {
    headManifestReadFails();
    const warnings = scopeWarnings();
    const editor = await w.jsonAs('OUT', '/agents/editor/config');
    expect([editor.status, editor.body.block?.file, editor.body.block?.behavior?.prompt]).toEqual([200, 'agents/editor.md', undefined]);
    expect(warnings()).toBe(1);
    restoreAll();
    expect((await w.jsonAs('OUT', '/agents/editor/config')).body.block?.behavior?.prompt).toBe('You edit.\nCarefully.\n');
  });

  test('My Kortix and the agent IAM opens to OUT stay readable; the agent IAM closes is hidden', async () => {
    headManifestReadFails();
    expect((await mk.jsonAs('OUT', '/agents/mykortix/config')).status).toBe(200);
    expect((await mk.jsonAs('OUT', '/agents/editor/config')).status).toBe(200);
    const writer = await mk.jsonAs('OUT', '/agents/writer/config');
    expect([writer.status, writer.body.code]).toEqual([404, 'agent_not_found']);
  });

  test('the owner, who is not scoped, gets every file and agent', async () => {
    headManifestReadFails();
    versionConfigFails();
    expect(await listed('OWNER')).toEqual(HEAD_FILES);
    const prompt = await w.jsonAs('OWNER', '/files/content?path=agents/writer.md');
    expect([prompt.status, prompt.body.content]).toEqual([200, WRITER_PROMPT]);
    expect((await w.jsonAs('OWNER', '/agents/writer/config')).status).toBe(200);
  });

  // Last: on a scope that fails open this write lands on `main`.
  test("a scoped-out member's edit of a hidden agent's prompt is not written", async () => {
    headManifestReadFails();
    const bytes = Buffer.from(WRITER_PROMPT);
    const revision = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const res = await w.send('OUT', 'PUT', '/files/content', { path: 'agents/writer.md', ref: 'main', content: 'Overwritten.\n', expected_revision: revision });
    expect([res.status, res.body]).toEqual([404, { error: 'File not found' }]);
    restoreAll();
    const read = await w.jsonAs('OWNER', '/files/content?path=agents/writer.md');
    expect(read.body.content).toBe(WRITER_PROMPT);
  });
});

// Last: on a write route that checks only the head config this write lands on `old`.
describe('a readable config: the edit route checks the paths of the branch written', () => {
  test("a scoped-out member's edit of a hidden agent's prompt at its path on another branch is not written", async () => {
    const old = 'You write. Old private prompt.\n';
    const revision = createHash('sha1').update(`blob ${Buffer.byteLength(old)}\0`).update(old).digest('hex');
    const res = await w.send('OUT', 'PUT', '/files/content', { path: 'prompts/writer.md', ref: 'old', content: 'Overwritten.\n', expected_revision: revision });
    expect([res.status, res.body]).toEqual([404, { error: 'File not found' }]);
    const read = await w.jsonAs('OWNER', '/files/content?path=prompts/writer.md&ref=old');
    expect(read.body.content).toBe(old);
  });
});
