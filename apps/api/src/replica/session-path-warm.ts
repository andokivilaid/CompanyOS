/**
 * Warm a new API task before it reports ready (`/health/ready`, bootstrap.ts).
 *
 * A task starts with an empty git cache (`/tmp/kortix/git-cache`) and no tip
 * proofs. The first session of a workspace on that task then builds the
 * workspace's config mirror inside `POST /sessions` (the roster read,
 * `loadProjectAgents` with `tip-proof`), and the session's env build waits on
 * the same mirror (the agent-config read). Every request that arrives meanwhile
 * shares that one build, so the first sessions after a deploy all wait on it:
 * on dev the first create on a new task spent 4.7 s in 63 git operations, and
 * a create sent 1 s later waited for it and finished at the same moment.
 *
 * Boot runs that roster read for the workspaces that started a session in the
 * last hour, before readiness. Bounded: at most `maxProjects` workspaces,
 * `concurrency` at once, and readiness waits at most `budgetMs`; a read still
 * running then finishes in the background. A failed read is logged and
 * ignored: the warm never stops a task from serving.
 */
import { projectSessions } from '@kortix/db';
import { desc, gt, inArray, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';

/**
 * How long readiness waits for the warm. ECS ignores the load balancer's
 * health of a new task for 120 s (`health_check_grace_period_seconds`,
 * infra/terraform/modules/ecs-api), and the task then needs 2 passing checks
 * 15 s apart, so readiness must come well inside ~85 s of the start. A cold
 * workspace mirror took ~4.7 s on dev.
 */
export const SESSION_PATH_WARM_BUDGET_MS = 15_000;
const WINDOW_MS = 60 * 60_000;
const MAX_PROJECTS = 20;
const CONCURRENCY = 4;

type ProjectRow = typeof projectsView.$inferSelect;

export interface SessionPathWarmDeps {
  /** The workspaces that started a session since `since`, newest first, at most `limit`. */
  recentProjects: (since: Date, limit: number) => Promise<ProjectRow[]>;
  /** The roster read a session create makes for `project`. */
  warmProject: (project: ProjectRow) => Promise<unknown>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface SessionPathWarmReport {
  projects: number;
  warmed: number;
  failed: number;
  /** Readiness stopped waiting at the budget; the rest finishes in the background. */
  timedOut: boolean;
  ms: number;
}

const liveDeps: SessionPathWarmDeps = {
  async recentProjects(since, limit) {
    const recent = await db
      .select({ projectId: projectSessions.projectId })
      .from(projectSessions)
      .where(gt(projectSessions.createdAt, since))
      .groupBy(projectSessions.projectId)
      .orderBy(desc(sql`max(${projectSessions.createdAt})`))
      .limit(limit);
    if (recent.length === 0) return [];
    return db.select().from(projectsView).where(inArray(projectsView.projectId, recent.map((row) => row.projectId)));
  },
  async warmProject(project) {
    // The same read `readSessionRoster` makes in `POST /sessions` (session-create.ts).
    const { loadProjectAgents } = await import('../projects/surface');
    return loadProjectAgents(project, { forceRefresh: 'tip-proof', rethrowReadErrors: true });
  },
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
};

export async function warmSessionPath(
  deps: SessionPathWarmDeps = liveDeps,
  options: { budgetMs?: number; windowMs?: number; maxProjects?: number; concurrency?: number } = {},
): Promise<SessionPathWarmReport> {
  const started = deps.now();
  const budgetMs = options.budgetMs ?? SESSION_PATH_WARM_BUDGET_MS;
  const report: SessionPathWarmReport = { projects: 0, warmed: 0, failed: 0, timedOut: false, ms: 0 };
  const run = async () => {
    const projects = await deps.recentProjects(new Date(started - (options.windowMs ?? WINDOW_MS)), options.maxProjects ?? MAX_PROJECTS);
    report.projects = projects.length;
    const queue = [...projects];
    const lane = async () => {
      for (let project = queue.shift(); project; project = queue.shift()) {
        try {
          await deps.warmProject(project);
          report.warmed += 1;
        } catch (error) {
          report.failed += 1;
          logger.warn('[session-path-warm] a workspace roster read failed; its first session reads it', {
            project_id: project.projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? CONCURRENCY) }, lane));
  };
  const finished = run().then(
    () => 'done' as const,
    (error: unknown) => {
      logger.warn('[session-path-warm] the warm did not run', { error: error instanceof Error ? error.message : String(error) });
      return 'done' as const;
    },
  );
  report.timedOut = (await Promise.race([finished, deps.sleep(budgetMs).then(() => 'budget' as const)])) === 'budget';
  report.ms = deps.now() - started;
  logger.info('[session-path-warm] done before ready', { ...report });
  return report;
}
