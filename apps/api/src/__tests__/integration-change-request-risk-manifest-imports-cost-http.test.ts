/**
 * The Review risk rating on a workspace whose kortix.yaml imports many files
 * (`imports:`). Reading such a manifest costs about five git processes per
 * imported file at each end of the merge, so:
 *
 * - A change that touches no file the manifest is built from (no `.yaml`,
 *   `.yml` or `.toml`, no root manifest) is rated without reading either
 *   manifest: its git processes do not grow with the imports.
 * - A change to an imported file is still read in full: a grant it widens is
 *   rated `grant_change`, as before.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream; every git
 * process the API starts is counted from `KORTIX_GIT_TRACE`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

const IMPORTED = 40;
/** A rating that reads no manifest: the clone, the tips, the path list, the secret scan, the diffs, the preview (measured 37). */
const RATING_GIT_BUDGET = 50;

const ROOT = [
  'default_agent: builder',
  'imports:',
  '  - agents/',
  'agents:',
  '  builder:',
  '    kortix_permissions: [project.gitops.push]',
  '',
].join('\n');
const agentFile = (n: number, permissions: string) => `agents:\n  agent-${n}:\n    kortix_permissions: [${permissions}]\n`;

type Risk = { level: string; reasons: Array<{ code: string }>; ready: boolean; head_sha: string };

let world: AutomergeWorld;
let traceDir = '';
let traceFile = '';
let savedTrace = config.KORTIX_GIT_TRACE;
let manager = '';

const gitLines = () => readFileSync(traceFile, 'utf8').split('\n').filter(Boolean);

async function openChangeRequest(number: number, branch: string, files: Record<string, string>): Promise<{ crId: string; head: string }> {
  const head = world.providerPush(branch, files);
  const [row] = await db
    .insert(changeRequests)
    .values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number,
      title: `Change ${number}`,
      baseRef: 'main',
      headRef: branch,
      headCommitSha: head,
      status: 'open',
      createdBy: world.MANAGER,
    })
    .returning({ crId: changeRequests.crId });
  return { crId: row!.crId, head };
}

/** One Review list read queues the ratings; polls the stored rating of `crId` for `head`, up to 30 s. */
async function ratingAfterReview(crId: string, head: string): Promise<{ risk: Risk; git: string[] }> {
  const mark = gitLines().length;
  const res = await world.get(`/v1/workspaces/${world.project.project_id}/review/items`, manager);
  expect(Array.isArray((res as { review_items?: unknown[] }).review_items), JSON.stringify(res)).toBe(true);
  const until = Date.now() + 30_000;
  for (;;) {
    const [row] = await db.select({ metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, crId));
    const risk = (row?.metadata as { risk?: Risk } | null)?.risk;
    if (risk?.head_sha === head) return { risk, git: gitLines().slice(mark) };
    if (Date.now() > until) throw new Error(`no rating for ${head}; stored: ${JSON.stringify(risk)}`);
    await Bun.sleep(100);
  }
}

beforeAll(async () => {
  traceDir = mkdtempSync(join(tmpdir(), 'cr-risk-imports-git-'));
  traceFile = join(traceDir, 'git.trace');
  writeFileSync(traceFile, '');
  savedTrace = config.KORTIX_GIT_TRACE;
  config.KORTIX_GIT_TRACE = traceFile;
  world = await createAutomergeWorld('cr-risk-imports');
  const files: Record<string, string> = { 'kortix.yaml': ROOT };
  for (let n = 1; n <= IMPORTED; n++) files[`agents/agent-${n}.yaml`] = agentFile(n, 'project.gitops.push');
  world.providerPush('main', files);
  manager = await world.personToken(world.MANAGER);
});

afterAll(async () => {
  config.KORTIX_GIT_TRACE = savedTrace;
  await world?.remove();
  if (traceDir) rmSync(traceDir, { recursive: true, force: true });
});

describe(`the Review rating with ${IMPORTED} imported manifest files`, () => {
  test(`a change to no manifest file is rated low with at most ${RATING_GIT_BUDGET} git processes`, async () => {
    const { crId, head } = await openChangeRequest(1, 'notes', { 'notes/a.md': 'a note\n', 'src/tool.ts': 'export const a = 1\n' });
    const { risk, git } = await ratingAfterReview(crId, head);
    expect({ level: risk.level, reasons: risk.reasons.map((r) => r.code), ready: risk.ready }).toEqual({
      level: 'medium',
      reasons: ['runs_code'],
      ready: true,
    });
    expect(git.length, git.join('\n')).toBeLessThanOrEqual(RATING_GIT_BUDGET);
  });

  test('a change that widens a grant in one imported file is still rated grant_change', async () => {
    const { crId, head } = await openChangeRequest(2, 'grant', { 'agents/agent-7.yaml': agentFile(7, 'project.gitops.push, project.agent.write') });
    const { risk } = await ratingAfterReview(crId, head);
    expect(risk.reasons.map((r) => r.code)).toContain('grant_change');
  });
});
