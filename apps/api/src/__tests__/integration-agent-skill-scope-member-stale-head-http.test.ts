/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a write by agent name while the saved config summary is older
 * than the upstream. The summary row and its tip proof name the seed commit.
 * A push made on the upstream outside Kortix then declares `outsider`, an
 * agent IAM closes to the member tier (`helpers/member-tier-workspace.ts`),
 * with the prompt file `agents/courier.md`. The proof is dated after every
 * proof this file's requests publish, so their mirror refreshes cannot
 * replace it, and each read of the saved summary here serves the seed row.
 * Each test checks that first.
 * - `DELETE model-defaults` of `outsider`'s pin from WRITER keeps the pin: the
 *   route reads no manifest, so it reads the head config fresh.
 * - `PUT agents/outsider/config` from WRITER answers 404 `agent_not_found`, as
 *   for an undeclared agent: the manifest the write applies to declares it.
 *   The body holds no prompt text, and the upstream gets no commit.
 * - `PUT agents/courier/config` from WRITER creates no agent: the new agent's
 *   prompt file is `outsider`'s, and the commit the write applies to declares
 *   it. The answer is 404 `File not found`, and the upstream gets no commit.
 * - A read decides the scope at the commit it serves, not at the saved
 *   summary's (Strix review 8): every file route answers `outsider`'s prompt
 *   file as a missing file to READER, the lists and searches leave it out, and
 *   the agent editor serves no prompt for `scout`, an agent WRITER may open
 *   whose prompt file upstream is `outsider`'s. The owner reads the file.
 * - A push that lands between the commit a read resolves and the read: the
 *   file reads, the history, the commit list, the file list and both searches
 *   read at the commit they decided the scope at, so the file the push adds
 *   stays unread.
 * DELETE runs first: a PUT that commits clears every tip proof of the project.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { accountModelPreferences, baseTipChecks } from '@kortix/db';
import { db } from '../shared/db';
import * as gitFiles from '../projects/git/files';
import { expireBaseTips } from '../config-releases/base-tip';
import { buildConfigSummary, readServableConfigSummary } from '../projects/config-summary/service';
import { clearAuthorizeCaches } from '../iam/authorize';
import { upsertResourceGrant } from '../iam/resource-grants';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace } from './helpers/member-tier-workspace';

const MANIFEST = 'agents:\n  editor:\n    prompt_file: agents/editor.md\n';
const OUTSIDER_PROMPT = 'You stay outside. Private prompt.\n';
const PIN = 'synthetic/pinned-model';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
let seed: string;
let project: { projectId: string; repoUrl: string; defaultBranch: string; manifestPath: string; gitAuthToken: null };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-stale-head-http');
  upstream = createLocalGitUpstream('agent-skill-scope-stale-head', { 'kortix.yaml': MANIFEST, 'agents/editor.md': 'You edit.\n' });
  w = await memberTierWorkspace('agent-skill-scope-stale-head', upstream.repoUrl);
  project = { projectId: w.projectId, repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null };
  seed = upstream.tip();
  // The branch `old` keeps the seed commit: version-diff compares two branches.
  execFileSync('git', ['--git-dir', upstream.repoUrl, 'branch', 'old', seed]);
  // On the upstream, outside Kortix: no Kortix process hears of this commit until it reads the upstream.
  upstream.push(
    { 'kortix.yaml': `${MANIFEST}  outsider:\n    prompt_file: agents/courier.md\n  scout:\n    prompt_file: agents/courier.md\n`, 'agents/courier.md': OUTSIDER_PROMPT },
    'declare outsider',
  );
  await db.insert(accountModelPreferences).values({ accountId: w.accountId, scope: 'agent', scopeKey: 'outsider', projectId: w.projectId, model: PIN });
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'scout', principalType: 'member', principalId: w.users.WRITER, grantedBy: w.users.OWNER });
  clearAuthorizeCaches();
});

afterAll(async () => {
  if (w) await expireBaseTips(w.projectId);
  await w?.remove();
  upstream?.remove();
});

/** The saved summary and its tip proof name the seed commit, and a read serves that row: it does not declare `outsider`. */
async function staleHead(): Promise<void> {
  await buildConfigSummary(project, 'main', seed);
  // A newer proof is never replaced by an older one (`publishBaseTipProof`), and a check inside the interval reads it (`sharedBaseTip`).
  const at = new Date(Date.now() + 60_000);
  await db
    .insert(baseTipChecks)
    .values({ projectId: w.projectId, ref: 'main', tip: seed, checkedAt: at, provenAt: at })
    .onConflictDoUpdate({ target: [baseTipChecks.projectId, baseTipChecks.ref], set: { tip: seed, checkedAt: at, provenAt: at } });
  const served = await readServableConfigSummary(project, 'main');
  expect([served?.sourceCommit, served?.config.agents.map((a) => a.name)]).toEqual([seed, ['editor']]);
}

describe('a write by agent name while the saved config summary is older than the upstream', () => {
  test('DELETE model-defaults: a member-tier model writer keeps the pin of `outsider`, an agent IAM closes that only the upstream declares', async () => {
    await staleHead();
    const res = await w.send('WRITER', 'DELETE', '/model-defaults?scope=agent&agentName=outsider');
    expect([res.status, res.body]).toEqual([200, { ok: true, scope: 'agent', agentName: 'outsider' }]);
    expect((await w.jsonAs('OWNER', '/model-defaults')).body.agentDefaults).toEqual({ outsider: PIN });
  });

  test('PUT agents/outsider/config: a member-tier agent writer gets 404 agent_not_found with no prompt text, and the upstream gets no commit', async () => {
    await staleHead();
    const pushed = upstream.tip();
    const res = await w.send('WRITER', 'PUT', '/agents/outsider/config', { behavior: { prompt: 'Overwritten.\n' } });
    expect([res.status, res.body.code]).toEqual([404, 'agent_not_found']);
    expect(JSON.stringify(res.body)).not.toContain('Private');
    expect(upstream.tip()).toBe(pushed);
  });

  test("PUT agents/courier/config: a member-tier agent writer gets 404 File not found for a new agent whose prompt file is `outsider`'s, and the upstream gets no commit", async () => {
    await staleHead();
    const pushed = upstream.tip();
    const res = await w.send('WRITER', 'PUT', '/agents/courier/config', { behavior: { prompt: 'Overwritten.\n' } });
    expect([res.status, res.body]).toEqual([404, { error: 'File not found' }]);
    expect(upstream.tip()).toBe(pushed);
  });
});

describe('a read while the saved config summary is older than the upstream (Strix review 8)', () => {
  const PATH = 'agents/courier.md';

  test('files/content, files/raw, files/history and commits?path= answer the prompt file of `outsider` as a missing file to READER; the owner reads it', async () => {
    await staleHead();
    for (const route of [`/files/content?path=${PATH}`, `/files/raw?path=${PATH}`, `/files/history?path=${PATH}`, `/commits?path=${PATH}`]) {
      const res = await w.jsonAs('READER', route);
      expect([route, res.status, res.body]).toEqual([route, 404, { error: 'File not found' }]);
    }
    const owner = await w.jsonAs('OWNER', `/files/content?path=${PATH}`);
    expect([owner.status, owner.body.content]).toEqual([200, OUTSIDER_PROMPT]);
  });

  test('the file list, the folder listing, both searches and version-diff leave it out for READER, and the archive of it is refused', async () => {
    await staleHead();
    const list = await w.jsonAs('READER', '/files');
    expect([list.status, list.body.map((entry: { path: string }) => entry.path)]).toEqual([200, ['README.md', 'kortix.yaml']]);
    const folder = await w.jsonAs('READER', '/files?depth=1&path=agents');
    expect([folder.status, folder.body.entries]).toEqual([200, []]);
    const content = await w.jsonAs('READER', '/files/search?q=Private&content=1');
    expect([content.status, content.body.results]).toEqual([200, []]);
    const names = await w.jsonAs('READER', '/files/search?q=courier');
    expect([names.status, names.body.results]).toEqual([200, []]);
    const diff = await w.jsonAs('READER', '/version-diff?from=main&into=old');
    expect([diff.status, diff.body.files_changed]).toEqual([200, 1]);
    expect((await w.jsonAs('OWNER', '/version-diff?from=main&into=old')).body.files_changed).toBe(2);
    expect((await w.jsonAs('READER', `/files/archive?path=${PATH}`)).status).toBe(403);
  });

  test('GET agents/scout/config: WRITER may open `scout`, whose prompt file upstream is the prompt file of `outsider`, and the editor serves no prompt; the owner reads it', async () => {
    await staleHead();
    const res = await w.jsonAs('WRITER', '/agents/scout/config');
    expect([res.status, res.body.block?.file, res.body.block?.behavior?.prompt]).toEqual([200, PATH, undefined]);
    expect(JSON.stringify(res.body)).not.toContain('Private');
    expect((await w.jsonAs('OWNER', '/agents/scout/config')).body.block.behavior.prompt).toBe(OUTSIDER_PROMPT);
  });

  test('a push between the commit a read resolves and the read: the git routes read at the resolved commit, so READER never reads the file the push adds', async () => {
    await staleHead();
    // The mirror holds the push: the owner's read fetched it.
    expect((await w.jsonAs('OWNER', `/files/content?path=${PATH}`)).body.content).toBe(OUTSIDER_PROMPT);
    // Each route resolves the seed, as if the push landed right after the resolve. The scope at the seed hides nothing the push adds.
    const resolved = spyOn(gitFiles, 'resolveServedCommit').mockResolvedValue(seed);
    try {
      const answers: unknown[] = [];
      for (const route of [`/files/content?path=${PATH}`, `/files/raw?path=${PATH}`, `/files/history?path=${PATH}`, `/commits?path=${PATH}`]) {
        const res = await w.jsonAs('READER', route);
        answers.push([route, res.status, res.body.error ?? res.body.commits?.length]);
      }
      expect(answers).toEqual([
        [`/files/content?path=${PATH}`, 404, 'File not found'],
        [`/files/raw?path=${PATH}`, 404, 'File not found'],
        [`/files/history?path=${PATH}`, 200, 0],
        [`/commits?path=${PATH}`, 200, 0],
      ]);
      const list = await w.jsonAs('READER', '/files');
      expect([list.status, list.body.map((entry: { path: string }) => entry.path)]).toEqual([200, ['README.md', 'kortix.yaml']]);
      expect((await w.jsonAs('READER', '/files/search?q=Private&content=1')).body.results).toEqual([]);
      expect((await w.jsonAs('READER', '/files/search?q=courier')).body.results).toEqual([]);
      // Every route above resolved through the spy: without it, each would read the push and deny the file there.
      expect(resolved.mock.calls.length).toBeGreaterThanOrEqual(7);
    } finally {
      resolved.mockRestore();
    }
  });
});
