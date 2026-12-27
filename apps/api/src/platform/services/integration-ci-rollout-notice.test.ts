/**
 * Integration test (real local DB): Deploy Prod raises and lowers the rollout
 * notice with `scripts/ci-rollout-notice.ts`, which writes the database row
 * directly because the API's admin write refuses every token without TOTP
 * (KRTX-5520). Each case runs the script as a process, the way CI does, and
 * reads the result through the API's own reader, so a change to the row's key
 * or shape on either side fails here.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { platformSettings } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { ROLLOUT_NOTICE_TITLE } from '@kortix/shared/rollout-notice';
import { db } from '../../shared/db';
import { DEFAULT_MAINTENANCE, maintenanceSetting, readMaintenance } from './maintenance-setting';

const SCRIPT = new URL('../../../../../scripts/ci-rollout-notice.ts', import.meta.url).pathname;

async function runScript(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(['bun', SCRIPT, ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** What GET /v1/system/maintenance serves after its cache refreshes. */
async function served() {
  await maintenanceSetting.refresh();
  return readMaintenance();
}

beforeEach(async () => {
  await db.delete(platformSettings).where(eq(platformSettings.key, 'maintenance_config'));
});

afterAll(async () => {
  await db.delete(platformSettings).where(eq(platformSettings.key, 'maintenance_config'));
});

describe('ci-rollout-notice.ts against the maintenance row the API reads', () => {
  test('raises the rollout notice, then lowers it', async () => {
    const before = Date.now();
    const on = await runScript(['on', 'v9.9.9']);
    expect(on).toMatchObject({ code: 0, stderr: '' });
    expect(on.stdout).toContain('Rollout notice raised');

    const raised = await served();
    expect(raised).toMatchObject({
      level: 'critical',
      title: ROLLOUT_NOTICE_TITLE,
      message: 'Deploying v9.9.9 — Kortix may be briefly unavailable.',
      startTime: null,
      endTime: null,
      affectedServices: [],
    });
    expect(Date.parse(raised.updatedAt)).toBeGreaterThanOrEqual(before - 1_000);

    const off = await runScript(['off']);
    expect(off).toMatchObject({ code: 0, stderr: '' });
    expect(off.stdout).toContain('Rollout notice lowered.');
    expect(await served()).toMatchObject({ level: 'none', title: '', message: '' });
  });

  test('replaces an expired rollout notice from an earlier release', async () => {
    await maintenanceSetting.write({
      ...DEFAULT_MAINTENANCE,
      level: 'critical',
      title: ROLLOUT_NOTICE_TITLE,
      message: 'Deploying v0.0.1 — Kortix may be briefly unavailable.',
      updatedAt: '2026-12-07T19:16:14.527Z',
    });
    // Readers already hide it: it is older than the 3 h lifetime.
    expect((await served()).level).toBe('none');

    expect((await runScript(['on', 'v9.9.9'])).code).toBe(0);
    expect(await served()).toMatchObject({
      level: 'critical',
      message: 'Deploying v9.9.9 — Kortix may be briefly unavailable.',
    });
  });

  for (const [level, title] of [
    ['critical', 'Database incident'],
    ['blocking', 'Emergency maintenance'],
    ['warning', 'Scheduled maintenance'],
  ] as const) {
    test(`leaves a ${level} notice set by a person in place on raise and on lower`, async () => {
      const manual = {
        ...DEFAULT_MAINTENANCE,
        level,
        title,
        message: 'Set from the admin console.',
        updatedAt: new Date().toISOString(),
      };
      await maintenanceSetting.write(manual);

      const on = await runScript(['on', 'v9.9.9']);
      expect(on.code).toBe(0);
      expect(on.stdout).toContain(`A notice set by a person is up (level=${level}, title="${title}")`);
      expect(await served()).toEqual(manual);

      const off = await runScript(['off']);
      expect(off.code).toBe(0);
      expect(off.stdout).toContain('is not the rollout notice');
      expect(await served()).toEqual(manual);
    });
  }

  test('lowering with no row writes nothing', async () => {
    const off = await runScript(['off']);
    expect(off.code).toBe(0);
    expect(off.stdout).toContain('is not the rollout notice (level=none');
    const rows = await db.select().from(platformSettings).where(eq(platformSettings.key, 'maintenance_config'));
    expect(rows).toEqual([]);
  });

  test('exits 1 with an error annotation after 4 refused attempts', async () => {
    const result = await runScript(['off'], {
      DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:1/postgres',
      ROLLOUT_NOTICE_RETRY_BASE_MS: '1',
    });
    expect(result.code).toBe(1);
    expect(result.stdout.match(/::warning::Rollout notice attempt \d\/4 failed/g)).toHaveLength(3);
    expect(result.stderr).toContain('::error::Rollout notice off failed after 4 attempts');
    expect(result.stderr).toContain('The rollout notice stays up until it expires.');
  });

  test('exits 2 on a usage error or a missing DATABASE_URL', async () => {
    expect((await runScript(['raise'])).code).toBe(2);
    expect((await runScript(['on', 'v9.9.9'], { DATABASE_URL: '' })).code).toBe(2);
  });
});
