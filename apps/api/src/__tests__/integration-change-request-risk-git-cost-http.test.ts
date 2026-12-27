/**
 * Review rates every open change request in the background
 * (`change-request-risk-compute.ts`), and checks each rating again once it is
 * 10 minutes old. Two costs are bounded here, on a workspace whose kortix.yaml
 * declares 12 agents:
 *
 * - A rating starts a fixed number of git processes, whatever the number of
 *   agents. The rating never reads which agents a merge configures (the merge
 *   route asks that itself), so it does not build each agent's release.
 * - A check of a rating whose base and head did not move keeps the rating: it
 *   resolves the two tips and starts no other git process.
 *
 * Moving the head rates the change again. Real HTTP routes, real PostgreSQL,
 * a real local git upstream; every git process the API starts is counted
 * from `KORTIX_GIT_TRACE`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeRequests } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { createAutomergeWorld, type AutomergeWorld } from './helpers/automerge-world';

const AGENTS = 12;
/**
 * What one rating may start: the mirror's first clone, the tip resolution,
 * the two manifest reads, the secret scan, the diffs and the merge preview
 * (43 measured). Building each agent's release added 71 with 12 agents.
 */
const RATING_GIT_BUDGET = 50;
/** What a check of an unmoved rating may start: a forced refresh and a resolve per ref (10 measured; a full rating was 88). */
const CHECK_GIT_BUDGET = 12;

const MANIFEST = [
  'default_agent: builder',
  'agents:',
  '  builder:',
  '    kortix_permissions: [project.gitops.push, project.config.automerge, project.agent.write]',
  ...Array.from({ length: AGENTS - 1 }, (_, i) => [`  agent-${i + 1}:`, '    kortix_permissions: [project.gitops.push]']).flat(),
  '',
].join('\n');

type Risk = { level: string; reasons: Array<{ code: string }>; ready: boolean; blocked: unknown; head_sha: string; base_sha: string; computed_at: string };

let world: AutomergeWorld;
let traceDir = '';
let traceFile = '';
let savedTrace = config.KORTIX_GIT_TRACE;
let manager = '';
let crId = '';

/** The git processes the API started since `mark` (a line count of the trace). */
const gitLines = () => readFileSync(traceFile, 'utf8').split('\n').filter(Boolean);
const gitSince = (mark: number) => gitLines().slice(mark);

const storedRisk = async (): Promise<Risk | null> => {
  const [row] = await db.select({ metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, crId));
  return ((row?.metadata as { risk?: Risk } | null)?.risk) ?? null;
};

/** One Review list read as the Manager: it queues the rating, as the Review page's poll does. */
async function readReview(): Promise<void> {
  const res = await world.get(`/v1/workspaces/${world.project.project_id}/review/items`, manager);
  expect(Array.isArray((res as { review_items?: unknown[] }).review_items), JSON.stringify(res)).toBe(true);
}

/** Polls the stored rating until `done` holds, up to 30 s. */
async function ratingWhen(done: (risk: Risk) => boolean): Promise<Risk> {
  const until = Date.now() + 30_000;
  for (;;) {
    const risk = await storedRisk();
    if (risk && done(risk)) return risk;
    if (Date.now() > until) throw new Error(`the rating never matched; stored: ${JSON.stringify(risk)}`);
    await Bun.sleep(100);
  }
}

beforeAll(async () => {
  traceDir = mkdtempSync(join(tmpdir(), 'cr-risk-git-'));
  traceFile = join(traceDir, 'git.trace');
  writeFileSync(traceFile, '');
  savedTrace = config.KORTIX_GIT_TRACE;
  config.KORTIX_GIT_TRACE = traceFile;
  world = await createAutomergeWorld('cr-risk-cost');
  world.providerPush('main', { 'kortix.yaml': MANIFEST });
  const head = world.providerPush('cr-1', { 'notes/cr-1.md': 'a note\n' });
  const [row] = await db
    .insert(changeRequests)
    .values({
      accountId: world.project.account_id,
      projectId: world.project.project_id,
      number: 1,
      title: 'Add a note',
      baseRef: 'main',
      headRef: 'cr-1',
      headCommitSha: head,
      status: 'open',
      createdBy: world.MANAGER,
    })
    .returning({ crId: changeRequests.crId });
  crId = row!.crId;
  manager = await world.personToken(world.MANAGER);
});

afterAll(async () => {
  config.KORTIX_GIT_TRACE = savedTrace;
  await world?.remove();
  if (traceDir) rmSync(traceDir, { recursive: true, force: true });
});

describe('the Review rating of a change request', () => {
  let first: Risk;

  test(`a rating starts at most ${RATING_GIT_BUDGET} git processes with ${AGENTS} agents in kortix.yaml`, async () => {
    const mark = gitLines().length;
    await readReview();
    first = await ratingWhen((risk) => risk.head_sha === world.tip('cr-1'));
    const started = gitSince(mark);
    expect({ level: first.level, reasons: first.reasons, ready: first.ready, blocked: first.blocked, base: first.base_sha }).toEqual({
      level: 'low',
      reasons: [],
      ready: true,
      blocked: null,
      base: world.tip('main'),
    });
    expect(started.length, started.join('\n')).toBeLessThanOrEqual(RATING_GIT_BUDGET);
  });

  test(`a check of a rating whose base and head did not move keeps it and starts at most ${CHECK_GIT_BUDGET} git processes`, async () => {
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    await db.execute(sql`
      update kortix.change_requests
         set metadata = jsonb_set(metadata, '{risk,computed_at}', to_jsonb(${old}::text))
       where cr_id = ${crId}::uuid`);
    const mark = gitLines().length;
    await readReview();
    const checked = await ratingWhen((risk) => risk.computed_at > old);
    const started = gitSince(mark);
    expect({ ...checked, computed_at: '' }).toEqual({ ...first, computed_at: '' });
    expect(started.length, started.join('\n')).toBeLessThanOrEqual(CHECK_GIT_BUDGET);
  });

  test('a head that moved is rated again, for the new head', async () => {
    const head = world.providerPush('cr-1', { 'notes/cr-1.md': 'a longer note\n' }, 'cr-1');
    await db.update(changeRequests).set({ headCommitSha: head }).where(eq(changeRequests.crId, crId));
    const mark = gitLines().length;
    await readReview();
    const rated = await ratingWhen((risk) => risk.head_sha === head);
    const started = gitSince(mark);
    expect({ level: rated.level, reasons: rated.reasons, ready: rated.ready, base: rated.base_sha }).toEqual({
      level: 'low',
      reasons: [],
      ready: true,
      base: world.tip('main'),
    });
    expect(started.length, started.join('\n')).toBeLessThanOrEqual(RATING_GIT_BUDGET);
  });
});
