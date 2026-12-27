/**
 * The session a sandbox credential belongs to, for the routes a box calls
 * with it (the config release descriptor, its archives, the session tree).
 */
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';
import { sandboxTokenMayActOnSession, type GitBackedProject } from '../projects/surface';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';

export interface ProjectRow {
  projectId: string;
  accountId: string;
  repoUrl: string;
  defaultBranch: string;
  manifestPath: string | null;
  /** The project's `metadata`: the `config_volume` flag resolves from it with no query. */
  metadata?: unknown;
}

export interface SessionRow {
  baseRef: string | null;
  agentName: string | null;
  metadata: unknown;
  /** `project_sessions.created_by` — whose access an agent re-point clears. */
  createdBy: string | null;
}

type Resolved<T> = { ok: true; value: T } | { ok: false; status: 400 | 403 | 404; error: string };

export function gitProject(row: ProjectRow): GitBackedProject & { metadata?: unknown } {
  return {
    projectId: row.projectId,
    repoUrl: row.repoUrl,
    defaultBranch: row.defaultBranch,
    manifestPath: row.manifestPath ?? 'kortix.yaml',
    gitAuthToken: null,
    ...('metadata' in row ? { metadata: row.metadata } : {}),
  };
}

/**
 * The live session a sandbox token belongs to, in this project. The token
 * must be the session's own credential (`sandbox_id == session_id`), and the
 * sandbox row must be `provisioning` or `active`. Same checks as the audit
 * ingestion route.
 */
export async function sandboxSession(
  c: Context,
  projectId: string,
  sessionId: string | null,
): Promise<Resolved<{ project: ProjectRow; session: SessionRow; sessionId: string }>> {
  const accountId = c.get('accountId') as string | undefined;
  const sandboxId = c.get('sandboxId') as string | undefined;
  if (!accountId || !sandboxId) {
    return { ok: false, status: 403, error: 'sandbox token is not scoped to a session' };
  }
  if (sessionId !== null && !sandboxTokenMayActOnSession(sandboxId, sessionId)) {
    return { ok: false, status: 403, error: 'sandbox token is not scoped to this session' };
  }
  const [row] = await db
    .select({
      sessionId: sessionSandboxes.sessionId,
      baseRef: projectSessions.baseRef,
      agentName: projectSessions.agentName,
      metadata: projectSessions.metadata,
      createdBy: projectSessions.createdBy,
      projectId: projectsView.projectId,
      accountId: projectsView.accountId,
      repoUrl: projectsView.repoUrl,
      defaultBranch: projectsView.defaultBranch,
      manifestPath: projectsView.manifestPath,
      projectMetadata: projectsView.metadata,
      projectStatus: projectsView.status,
    })
    .from(sessionSandboxes)
    .innerJoin(
      projectSessions,
      and(
        eq(projectSessions.accountId, sessionSandboxes.accountId),
        eq(projectSessions.projectId, sessionSandboxes.projectId),
        eq(projectSessions.sessionId, sessionSandboxes.sessionId),
      ),
    )
    .innerJoin(projectsView, eq(projectsView.projectId, sessionSandboxes.projectId))
    .where(
      and(
        eq(sessionSandboxes.sandboxId, sandboxId),
        eq(sessionSandboxes.accountId, accountId),
        eq(sessionSandboxes.projectId, projectId),
        inArray(sessionSandboxes.status, ['provisioning', 'active']),
      ),
    )
    .limit(1);
  if (!row || (row.sessionId ?? sandboxId) !== (sessionId ?? sandboxId)) {
    return { ok: false, status: 403, error: 'sandbox token is not scoped to this workspace and session' };
  }
  if (row.projectStatus === 'archived') return { ok: false, status: 404, error: 'Not found' };
  return {
    ok: true,
    value: {
      sessionId: row.sessionId ?? sandboxId,
      project: {
        projectId: row.projectId,
        accountId: row.accountId,
        repoUrl: row.repoUrl,
        defaultBranch: row.defaultBranch,
        manifestPath: row.manifestPath,
        metadata: row.projectMetadata,
      },
      session: {
        baseRef: row.baseRef,
        agentName: row.agentName,
        metadata: row.metadata,
        createdBy: row.createdBy,
      },
    },
  };
}
