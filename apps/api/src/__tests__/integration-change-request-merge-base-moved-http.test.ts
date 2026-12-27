/**
 * A change request merges although its base branch moved during the merge.
 *
 * The merge route checks the change against the base tip, then merges with
 * `expectedBaseSha`. Agents push to `main` all the time, so the base often
 * moved in the seconds between, and the person got a 409 "moved after it was
 * checked … Retry the merge." The route now runs the check again against the
 * new tip and merges, up to 3 attempts. A base that keeps moving still answers
 * 409 `CR_HEAD_MOVED`.
 *
 * Real HTTP route, real Postgres, real git: `mergeBranches` is wrapped only to
 * push a commit to the upstream's `main` right before it runs, which is the
 * race exactly.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountMembers, accounts, changeRequests, projectMembers, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const realGit = { ...(await import('../projects/git')) };
// Captured before mock.module: the module namespace is live and would point
// at the wrapper itself.
const realMergeBranches = realGit.mergeBranches;
/** How many concurrent pushes to `main` the next merges race against. */
let racingPushes = 0;
let mergeCalls = 0;
let pushes = 0;
mock.module('../projects/git', () => ({
  ...realGit,
  mergeBranches: async (...args: Parameters<typeof realMergeBranches>) => {
    mergeCalls += 1;
    if (racingPushes > 0) {
      racingPushes -= 1;
      pushes += 1;
      pushBranch(upstream.repoUrl, 'main', `concurrent-${pushes}.txt`);
    }
    return realMergeBranches(...args);
  },
}));
const { app } = await import('../index');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const MANAGER = crypto.randomUUID();

const minted: string[] = [];
let upstream: LocalGitUpstream;
const seededDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  }).toString();
}

/** Commits `file` on top of `main` and pushes it to `branch`. */
function pushBranch(repoUrl: string, branch: string, file: string): void {
  const work = mkdtempSync(join(tmpdir(), 'kortix-cr-merge-base-moved-'));
  seededDirs.push(work);
  git(work, 'clone', '-q', '--branch', 'main', repoUrl, '.');
  writeFileSync(join(work, file), `${file}\n`);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', `add ${file}`);
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
}

function filesOnMain(): string[] {
  return git(upstream.repoUrl, 'ls-tree', '--name-only', 'main').trim().split('\n');
}

const post = (path: string, secret: string) =>
  app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: '{}',
  });

beforeAll(async () => {
  upstream = createLocalGitUpstream('cr-merge-base-moved');
  pushBranch(upstream.repoUrl, 'cr-1', 'feature-1.txt');
  pushBranch(upstream.repoUrl, 'cr-2', 'feature-2.txt');
  pushBranch(upstream.repoUrl, 'cr-3', 'feature-3.txt');

  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);

  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'cr-merge-base-moved-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'cr-merge-base-moved-test-project',
    repoUrl: upstream.repoUrl,
  });
  await insertIntoView(db, accountMembers, [
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
  ]);
  await db.insert(changeRequests).values([1, 2, 3].map((number) => ({
    accountId: ACCOUNT,
    projectId: PROJECT,
    number,
    title: `Change ${number}`,
    baseRef: 'main',
    headRef: `cr-${number}`,
    status: 'open' as const,
    createdBy: MANAGER,
  })));
});

afterAll(async () => {
  for (const tokenId of minted) {
    await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  }
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
  for (const dir of seededDirs) rmSync(dir, { recursive: true, force: true });
});

async function managerToken(): Promise<string> {
  const t = await createAccountToken({ accountId: ACCOUNT, userId: MANAGER, projectId: PROJECT, name: 'cr-merge-base-moved-test' });
  minted.push(t.tokenId);
  return t.secretKey;
}

async function statusOf(number: number): Promise<string | undefined> {
  const [row] = await db
    .select({ status: changeRequests.status })
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, number)));
  return row?.status;
}

describe('a change request merges although its base branch moved during the merge', () => {
  test('one push to main during the merge: the route checks again and merges both', async () => {
    racingPushes = 1;
    mergeCalls = 0;
    const res = await post(`/v1/projects/${PROJECT}/change-requests/1/merge`, await managerToken());
    expect(res.status, await res.text()).toBe(200);
    expect(mergeCalls).toBe(2);
    expect(await statusOf(1)).toBe('merged');
    // The merge landed on top of the concurrent push and kept it.
    expect(filesOnMain()).toEqual(expect.arrayContaining(['feature-1.txt', 'concurrent-1.txt']));
  });

  test('main moves on every attempt: 409 CR_HEAD_MOVED after 3 attempts, nothing merged', async () => {
    racingPushes = 3;
    mergeCalls = 0;
    const res = await post(`/v1/projects/${PROJECT}/change-requests/2/merge`, await managerToken());
    const body = (await res.json()) as { code?: string };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body.code, JSON.stringify(body)).toBe('CR_HEAD_MOVED');
    expect(mergeCalls).toBe(3);
    expect(await statusOf(2)).toBe('open');
    expect(filesOnMain()).not.toContain('feature-2.txt');
  });

  test('a reviewer decision cannot follow a moving base onto a different commit', async () => {
    const { actorForUser } = await import('../iam/actor');
    const { mergeChangeRequest } = await import('../projects/change-request-merge');
    const [project] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
    const [cr] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, PROJECT), eq(changeRequests.number, 3)));
    const reviewedBaseSha = git(upstream.repoUrl, 'rev-parse', 'main').trim();
    const expectedHeadSha = git(upstream.repoUrl, 'rev-parse', cr.headRef).trim();
    racingPushes = 1;
    mergeCalls = 0;
    const result = await mergeChangeRequest({
      caller: { actor: actorForUser(MANAGER, ACCOUNT), isSessionPrincipal: false, agentGrant: null },
      project, cr, reviewedBaseSha, expectedHeadSha, ownPushedTip: expectedHeadSha,
      mode: 'auto', mergedBy: MANAGER, visibleTo: undefined,
    });
    expect(result.ok ? 'merged' : result.code).toBe('CR_REVIEW_REQUIRED');
    expect(mergeCalls).toBe(1);
    expect(await statusOf(3)).toBe('open');
    expect(filesOnMain()).not.toContain('feature-3.txt');
  });
});
