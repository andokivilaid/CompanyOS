import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_AUDIT_POOL_MAX,
  DEFAULT_DB_POOL_MAX,
  LEADER_ELECTION_POOL_MAX,
  PG_BROADCAST_POOL_MAX,
  PROD_API_MAX_TASKS,
  PROD_DB_NON_API_RESERVE,
  PROD_DB_ROLLING_CONNECTION_CEILING,
  PROD_DB_USABLE_CONNECTIONS,
  PROD_WORKER_TASKS,
  ROLLING_TASK_OVERLAP,
  AUDIT_ARCHIVE_POOL_MAX,
  DEV_API_MAX_TASKS,
  DEV_DB_POOL_MAX,
  DEV_POOLER_NON_API_RESERVE,
  DEV_POOLER_ROLLING_CLIENT_CEILING,
  DEV_POOLER_SESSION_CLIENTS,
  DEV_WORKER_TASKS,
} from './database-capacity';

describe('production database connection capacity', () => {
  test('pins every API-owned connection pool in the rollout budget', () => {
    expect(DEFAULT_DB_POOL_MAX).toBe(6);
    expect(DEFAULT_AUDIT_POOL_MAX).toBe(2);
    expect(LEADER_ELECTION_POOL_MAX).toBe(1);
    expect(PG_BROADCAST_POOL_MAX).toBe(1);
  });

  test('keeps the boot schema probe on the shared request pool', () => {
    // The deployed-env drift probe used to open its own transient postgres
    // client at boot, which the rolling-deployment ceiling had to count at
    // one extra connection per starting task (KRTX-2020). It must query
    // through the request pool instead — zero marginal connections.
    const ensureSchema = readFileSync(new URL('../ensure-schema.ts', import.meta.url), 'utf8');
    expect(ensureSchema).not.toMatch(/postgres\(/);
    expect(ensureSchema).toContain("import { db } from './shared/db'");
  });

  test('keeps high-volume audit writers on the bounded audit pool', () => {
    const auditDb = readFileSync(new URL('./audit-db.ts', import.meta.url), 'utf8');
    expect(auditDb).toContain("import { DEFAULT_AUDIT_POOL_MAX } from './database-capacity'");
    expect(auditDb).toContain("intFromEnv('DB_AUDIT_POOL_MAX', DEFAULT_AUDIT_POOL_MAX)");

    for (const relativePath of [
      '../projects/routes/project-audit.ts',
      './audit.ts',
      './gateway-logs.ts',
    ]) {
      const writer = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
      expect(writer).toContain('auditDb()');
    }
  });

  test('keeps the base-move LISTEN/NOTIFY connection on the bounded broadcast pool', () => {
    // apps/api/src/bootstrap.ts awaits startConfigBaseMoveBroadcast() on EVERY
    // replica at boot (not leader-gated), and the listener is never released:
    // this is a long-lived, per-task connection exactly like the leader-election
    // one, and the rolling-deployment ceiling must count it the same way.
    const pgBroadcast = readFileSync(new URL('./pg-broadcast.ts', import.meta.url), 'utf8');
    expect(pgBroadcast).toContain("import { PG_BROADCAST_POOL_MAX } from './database-capacity'");
    expect(pgBroadcast).toContain('max: PG_BROADCAST_POOL_MAX');

    // The boot wiring moved into bootstrap.ts (KRTX-347 split).
    const boot = readFileSync(new URL('../bootstrap.ts', import.meta.url), 'utf8');
    expect(boot).toContain('startConfigBaseMoveBroadcast');
  });

  test('keeps a maximum rolling deployment below the usable PostgreSQL limit', () => {
    expect(PROD_API_MAX_TASKS).toBe(10);
    expect(ROLLING_TASK_OVERLAP).toBe(2);
    expect(PROD_DB_USABLE_CONNECTIONS).toBe(237);
    expect(PROD_DB_NON_API_RESERVE).toBe(32);
    // Recomputed from the pins above, not trusted: the exported ceiling must
    // equal tasks × overlap × per-task long-lived pools. The boot schema probe
    // is no longer a term — it rides the request pool.
    // A web task never opens the leader-election client; the worker does.
    const webTask = DEFAULT_DB_POOL_MAX + DEFAULT_AUDIT_POOL_MAX + PG_BROADCAST_POOL_MAX;
    const workerTask = webTask + LEADER_ELECTION_POOL_MAX;
    expect(PROD_WORKER_TASKS).toBe(1);
    expect(PROD_DB_ROLLING_CONNECTION_CEILING).toBe(
      PROD_API_MAX_TASKS * ROLLING_TASK_OVERLAP * webTask + PROD_WORKER_TASKS * ROLLING_TASK_OVERLAP * workerTask,
    );
    expect(PROD_DB_ROLLING_CONNECTION_CEILING).toBe(200);
    expect(PROD_DB_ROLLING_CONNECTION_CEILING).toBeLessThanOrEqual(
      PROD_DB_USABLE_CONNECTIONS - PROD_DB_NON_API_RESERVE,
    );
  });

  test('matches the production ECS capacity and deployment overlap', () => {
    const productionTerraform = readFileSync(
      new URL('../../../../infra/terraform/environments/prod/main.tf', import.meta.url),
      'utf8',
    );
    const ecsModule = readFileSync(
      new URL('../../../../infra/terraform/modules/ecs-api/main.tf', import.meta.url),
      'utf8',
    );

    expect(productionTerraform).toMatch(/module "api"[\s\S]*?max_capacity\s*=\s*10/);
    // The live production root since the EU move.
    const frankfurt = readFileSync(
      new URL('../../../../infra/terraform/environments/prod-eu-central-1/main.tf', import.meta.url),
      'utf8',
    );
    expect(frankfurt).toMatch(/module "api"[\s\S]*?max_capacity\s*=\s*10\b/);
    expect(ecsModule).toMatch(/deployment_maximum_percent\s*=\s*200/);
  });
});

describe('dev database pooler capacity', () => {
  test("a maximum dev roll fits the pooler's 50 session clients, transient pools counted", () => {
    expect(DEV_POOLER_SESSION_CLIENTS).toBe(50);
    expect(DEV_DB_POOL_MAX).toBe(4);
    expect(DEV_API_MAX_TASKS).toBe(2);
    expect(DEV_WORKER_TASKS).toBe(1);
    expect(AUDIT_ARCHIVE_POOL_MAX).toBe(2);
    // Recomputed, not trusted. A web task: request pool, audit pool, the
    // broadcast client's NOTIFY pool and its LISTEN connection.
    const webTask = DEV_DB_POOL_MAX + DEFAULT_AUDIT_POOL_MAX + PG_BROADCAST_POOL_MAX + 1;
    const workerTask = webTask + LEADER_ELECTION_POOL_MAX + AUDIT_ARCHIVE_POOL_MAX;
    const apiRoll = DEV_API_MAX_TASKS * ROLLING_TASK_OVERLAP * webTask + DEV_WORKER_TASKS * workerTask;
    const workerRoll = DEV_API_MAX_TASKS * webTask + DEV_WORKER_TASKS * ROLLING_TASK_OVERLAP * workerTask;
    expect(DEV_POOLER_ROLLING_CLIENT_CEILING).toBe(apiRoll);
    expect(apiRoll).toBe(43);
    expect(workerRoll).toBeLessThan(apiRoll);
    expect(DEV_POOLER_ROLLING_CLIENT_CEILING).toBeLessThanOrEqual(DEV_POOLER_SESSION_CLIENTS - DEV_POOLER_NON_API_RESERVE);
    // One more task does not fit: the reason the ceiling is the floor.
    expect((DEV_API_MAX_TASKS + 1) * ROLLING_TASK_OVERLAP * webTask + DEV_WORKER_TASKS * workerTask).toBeGreaterThan(DEV_POOLER_SESSION_CLIENTS);
  });

  test('matches what dev deploys: the ECS ceiling and the request pool', () => {
    const devTerraform = readFileSync(
      new URL('../../../../infra/terraform/environments/dev-eu-central-1/main.tf', import.meta.url),
      'utf8',
    );
    expect(devTerraform).toMatch(new RegExp(`module "api"[\\s\\S]*?max_capacity\\s*=\\s*${DEV_API_MAX_TASKS}\\b`));
    const deployDev = readFileSync(new URL('../../../../.github/workflows/deploy-dev.yml', import.meta.url), 'utf8');
    expect(deployDev).toContain(`"DB_POOL_MAX":"${DEV_DB_POOL_MAX}"`);
  });

  test('the archive job and the broadcast client open the pools the budget counts', () => {
    const archive = readFileSync(new URL('./audit-archive/worker.ts', import.meta.url), 'utf8');
    expect(archive).toContain('max: AUDIT_ARCHIVE_POOL_MAX');
    const broadcast = readFileSync(new URL('./pg-broadcast.ts', import.meta.url), 'utf8');
    // The NOTIFY pool idles out; the LISTEN connection is the one that stays.
    expect(broadcast).toContain('idle_timeout: 30,');
    expect(broadcast).toContain('await sql?.end({ timeout: 0 })');
  });
});
