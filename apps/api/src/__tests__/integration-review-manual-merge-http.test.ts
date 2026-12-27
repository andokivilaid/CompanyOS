import { expect, test } from 'bun:test';
import { autoMergeAfterPush } from '../projects/change-request-automerge';
import { loadProjectRow } from '../projects/lib/project-access';
import { agentProfiles, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { createAutomergeWorld } from './helpers/automerge-world';

test('manual merge honors the origin review policy while a person can still decide', async () => {
  const world = await createAutomergeWorld('review-manual');
  await world.setFlag(true, 'review_outcome');
  const projectId = world.project.project_id;
  const path = `/v1/projects/${projectId}/change-requests`;
  try {
    const author = await world.session('reviewer', world.MANAGER);
    const other = await world.session('builder', world.MANAGER);
    const sessionKey = async (sessionId: string) =>
      (
        await createAccountToken({
          accountId: world.project.account_id,
          userId: world.MANAGER,
          projectId,
          sessionId,
          name: 'review-test',
        })
      ).secretKey;
    const submitter = await sessionKey(author.sessionId);
    const agent = await sessionKey(other.sessionId);
    const person = await world.personToken(world.MANAGER);
    await db.insert(agentProfiles).values({ projectId, agentName: 'reviewer', reviewPolicy: { mode: 'human' } });
    for (const mode of ['human', 'agent', 'automatic']) {
      await db.update(agentProfiles).set({ reviewPolicy: { mode } }).where(eq(agentProfiles.projectId, projectId));
      await world.pushBranch(author.branch, { [mode + '.txt']: 'Review this change.\n' });
      const opened = await world.post(path, submitter, { title: mode, head_ref: author.branch });
      expect(opened.status).toBe(201);
      const cr = (await opened.json()) as { number: number; origin_session_id: string };
      expect(cr.origin_session_id).toBe(author.sessionId);
      const merge = (token: string) => world.post(`${path}/${cr.number}/merge`, token, {});
      if (mode === 'human') {
        await db
          .update(projectSessions)
          .set({ agentName: 'builder' })
          .where(eq(projectSessions.sessionId, author.sessionId));
      }
      const before = world.tip('main');
      const decision = await merge(agent);
      if (mode === 'automatic') {
        expect(decision.status).toBe(200);
      } else {
        expect(decision.status).toBe(403);
        expect(await decision.json()).toMatchObject({ code: 'CR_REVIEW_REQUIRED' });
        expect(world.tip('main')).toBe(before);
        expect((await merge(person)).status).toBe(200);
        await db
          .update(projectSessions)
          .set({ agentName: 'reviewer' })
          .where(eq(projectSessions.sessionId, author.sessionId));
      }
    }
  } finally {
    await world.remove();
  }
});

test('switching the session agent keeps the review hold on the next push', async () => {
  const world = await createAutomergeWorld('review-agent-switch');
  const projectId = world.project.project_id;
  try {
    await world.setFlag(true);
    await world.setFlag(true, 'review_outcome');
    const author = await world.session('builder', world.MANAGER);
    await db.insert(agentProfiles).values({ projectId, agentName: 'builder', reviewPolicy: { mode: 'human' } });
    const before = world.tip('main');
    await world.pushBranch(author.branch, { 'draft.txt': 'Draft' });
    const opened = await world.post(`/v1/projects/${projectId}/change-requests`, author.secret, {
      title: 'Review draft',
      head_ref: author.branch,
    });
    expect(opened.status).toBe(201);
    expect(await opened.json()).toMatchObject({ status: 'open', auto_merge: { code: 'CR_REVIEW_REQUIRED' } });
    await db
      .update(projectSessions)
      .set({ agentName: 'reviewer' })
      .where(eq(projectSessions.sessionId, author.sessionId));
    const newSha = await world.pushBranch(author.branch, { 'draft.txt': 'Updated' }, author.branch);
    const rows = await autoMergeAfterPush({
      project: (await loadProjectRow(projectId))!,
      sessionId: author.sessionId,
      tokenId: author.tokenId,
      updates: [{ ref: `refs/heads/${author.branch}`, newSha }],
    });
    expect(rows.map((row) => row.status)).toEqual(['open']);
    expect(world.tip('main')).toBe(before);
  } finally {
    await world.remove();
  }
});
