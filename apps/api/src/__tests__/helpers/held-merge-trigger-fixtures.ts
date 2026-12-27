/**
 * The fixtures of the suites whose held change merges ask the trigger
 * routes' agent and pinned-session checks (Config Volume Plan P4.4): the
 * merging person, trigger entries, sessions a trigger can pin, the held
 * writes of an agent session and the reads the suites assert on. Synthetic
 * names only.
 */
import { expect } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import { projectSessions } from '@kortix/db';
import { db } from '../../shared/db';
import { upsertResourceGrant } from '../../iam';
import { call, type Workspace } from './config-volume-write-refusal';
import type { heldChangeFixtures } from './held-change-fixtures';
import { configPath } from './held-scope-fixtures';

/** The answer of a held write: 202 and the held fields. Its change request. */
export function expectHeld(r: { status: number; body: Record<string, unknown> }) {
  expect(r).toMatchObject({ status: 202, body: { held: true } });
  return r.body.change_request as { cr_id: string; number: number };
}

/** A cron trigger entry of kortix.yaml; `extra` adds its own lines (each indented 4 spaces). */
export const cronTrigger = (slug: string, ...extra: string[]) =>
  [`  - slug: ${slug}`, '    type: cron', '    cron: "0 9 * * *"', '    prompt: synthetic', ...extra.map((line) => `    ${line}`), ''].join('\n');

export function heldMergeTriggerFixtures(fx: ReturnType<typeof heldChangeFixtures>) {
  const triggersPath = (w: Workspace, rest = '') => `/v1/projects/${w.projectId}/triggers${rest}`;
  const mergePath = (w: Workspace, crId: string) => fx.changeRequestsPath(w, `/${crId}/merge`);

  /** `wide` granted to the owner alone: an explicit grant closes it to every other person, the Manager role included. */
  async function closeWide(w: Workspace) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'wide', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
  }

  /**
   * The merging person: every Manager action (a custom role, so an agent no
   * grant names is closed to them) and a grant of `worker`. They may run
   * `worker`, never `wide`.
   */
  async function merger(w: Workspace) {
    const person = await fx.personWithout(w, []);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: person.userId, grantedBy: w.owner });
    return person;
  }

  /** The agent trigger `slug` names in `file` at the head of `w` (`agent`, or `run.agent`), or null when no trigger has that slug. */
  function triggerAgentAtHead(w: Workspace, slug: string, file = 'kortix.yaml'): string | null | undefined {
    const parsed = parseYaml(fx.fileAtHead(w, file) ?? '') as { triggers?: Array<{ slug?: string; agent?: string; run?: { agent?: string } }> } | null;
    const entry = (parsed?.triggers ?? []).find((t) => t.slug === slug);
    return entry ? (entry.agent ?? entry.run?.agent) : null;
  }

  /** The body of `POST /config/changes` that writes `files` and `removes` on the head of `w`. */
  const changeOf = (w: Workspace, files: Record<string, string>, removes: string[], message: string) => ({
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
    base: fx.headOf(w),
    message,
  });

  /** An agent session on `w` that may not automerge writes `files` on the head over POST /config/changes: held (202). The request's id. */
  async function holdConfig(w: Workspace, launcher: string, files: Record<string, string>, removes: string[] = []): Promise<string> {
    const { bearer } = await fx.agentSession(w, launcher, ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write']);
    return expectHeld(await call(bearer, 'POST', configPath(w, '/changes'), changeOf(w, files, removes, 'synthetic: held'))).cr_id;
  }

  /** The owner saves `files` on the head of `w`: a person's write saves a new version (200). */
  async function ownerSaves(w: Workspace, files: Record<string, string>): Promise<void> {
    expect((await call(w, 'POST', configPath(w, '/changes'), changeOf(w, files, [], 'synthetic: a person saves'))).status).toBe(200);
  }

  /**
   * A session of `agent` on `w` started by `createdBy`, with `visibility`: a session a trigger can pin. `deleted`: a deleted
   * session (its tombstone). `origin` `backend`: a session started through the API for one end user, which a session-bound
   * token reads only when it is its own (`isSessionTargetVisibleToCaller`).
   */
  async function sessionOf(w: Workspace, agent: string, createdBy: string, visibility: 'private' | 'project', deleted = false, origin: 'backend' | null = null) {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId,
      accountId: w.accountId,
      projectId: w.projectId,
      branchName: `session-${sessionId.slice(0, 8)}`,
      agentName: agent,
      createdBy,
      visibility,
      ...(deleted ? { metadata: { deletedAt: '2026-12-01T00:00:00.000Z' } } : {}),
      ...(origin ? { origin } : {}),
    });
    return sessionId;
  }

  return { triggersPath, mergePath, closeWide, merger, triggerAgentAtHead, holdConfig, ownerSaves, sessionOf };
}
