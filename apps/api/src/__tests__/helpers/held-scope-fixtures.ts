/**
 * The fixtures of the held change scope suites (Config Volume Plan P4.4): a
 * workspace served from its config volume whose agent `secretive` (prompt
 * file `agents/secretive.md`) is granted to the owner alone, the manager the
 * scope applies to, the held writes of an agent session, and the reads the
 * suites assert on. Synthetic names only.
 */
import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { changeRequests } from '@kortix/db';
import { db } from '../../shared/db';
import { upsertResourceGrant } from '../../iam';
import { call, type Workspace } from './config-volume-write-refusal';
import { ROSTER, type heldChangeFixtures } from './held-change-fixtures';

/** What an agent session needs to reach the config version routes and write an agent's prompt file. */
const SESSION_GRANT = ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.agent.write'];

export const configPath = (w: Workspace, rest: string) => `/v1/workspaces/${w.projectId}/config${rest}`;
export const filePath = (w: Workspace, path: string) => `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`;

/** ROSTER with `secretive`, whose prompt file is `agents/secretive.md`. */
export const SCOPED = ROSTER.replace(
  '  narrow:\n',
  '  secretive:\n    tools: "*"\n    kortix_permissions: [project.agent.write]\n    connectors: []\n    secrets: []\n    prompt_file: agents/secretive.md\n  narrow:\n',
);

/** The paths of a diff answer's `files`. */
export const pathsOf = (body: Record<string, unknown>) => (body.files as Array<{ path: string }>).map((f) => f.path);

/** The status of request `crId`. */
export async function statusOf(crId: string): Promise<string> {
  return (await db.select({ status: changeRequests.status }).from(changeRequests).where(eq(changeRequests.crId, crId)))[0]!.status;
}

export function heldScopeFixtures(fx: ReturnType<typeof heldChangeFixtures>) {
  /**
   * A workspace served from its config volume with SCOPED, the prompt file
   * `agents/secretive.md` and `volume`. `secretive` is granted to the owner
   * alone, so the scope applies to `manager` (every action of the system
   * Manager role) and hides that file from them.
   */
  async function scopedWorkspace(volume: Record<string, string> = {}) {
    const { w, writers } = await fx.served({}, { 'agents/secretive.md': 'Synthetic hidden prompt v1.\n', ...volume }, SCOPED);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'secretive', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    const manager = await fx.personWithout(w, []);
    // The scope applies to the manager: the file routes hide the prompt file.
    expect((await call(manager.bearer, 'GET', filePath(w, 'agents/secretive.md'))).status).toBe(404);
    return { w, writers, manager };
  }

  /** The body of `POST /config/changes` that writes `files` and `removes` on the head of `w`. */
  const changeOf = (w: Workspace, files: Record<string, string>, removes: string[], message: string) => ({
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    removes,
    base: fx.headOf(w),
    message,
  });

  /**
   * A new agent session on `w` that may not automerge, launched by `launcher`.
   * Each call writes `files` and `removes` over HTTP on the head: held (202),
   * each in the session's one held change, at the base it read. The request's id.
   */
  async function heldSession(w: Workspace, launcher: string) {
    const { bearer } = await fx.agentSession(w, launcher, SESSION_GRANT);
    return async (files: Record<string, string>, removes: string[] = []): Promise<string> => {
      const r = await call(bearer, 'POST', configPath(w, '/changes'), changeOf(w, files, removes, 'synthetic: held'));
      expect(r).toMatchObject({ status: 202, body: { held: true } });
      return (r.body.change_request as { cr_id: string }).cr_id;
    };
  }

  /** A new agent session on `w` that may not automerge writes `files` over HTTP on the head: held (202). The request's id. */
  async function hold(w: Workspace, launcher: string, files: Record<string, string>): Promise<string> {
    return (await heldSession(w, launcher))(files);
  }

  /** The owner saves `files` and `removes` on the head of `w`: a person's write saves a new version (200). */
  async function ownerSaves(w: Workspace, files: Record<string, string>, removes: string[] = []): Promise<void> {
    expect((await call(w, 'POST', configPath(w, '/changes'), changeOf(w, files, removes, 'synthetic: a person saves'))).status).toBe(200);
  }

  return { scopedWorkspace, heldSession, hold, ownerSaves };
}
