import { expect, test } from 'bun:test';

// Exercise the real SDK: one failed batch must not print an error per log and
// feed those errors back through the patched console into another batch.
test('a refused logging connection produces one local warning without recursive error logs', () => {
  const run = Bun.spawnSync([
    process.execPath, '-e', `
      const { logger } = await import('./src/lib/logger.ts');
      logger.info('synthetic-first');
      logger.info('synthetic-second');
      logger.info('synthetic-third');
      await logger.flush().catch(() => {});
      logger.error('synthetic-application-failure');
      await logger.flush().catch(() => {});
    `,
  ], {
    cwd: new URL('../..', import.meta.url).pathname,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      BETTERSTACK_API_LOG_TOKEN: 'synthetic-token',
      BETTERSTACK_API_LOG_HOST: '127.0.0.1:1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 12_000,
  });
  const stderr = run.stderr.toString();
  expect(run.exitCode, stderr).toBe(0);
  expect(stderr.match(/Logging transport failed/g)).toHaveLength(1);
  expect(stderr).not.toContain('ECONNREFUSED');
  expect(stderr.match(/synthetic-application-failure/g)).toHaveLength(1);
  expect(stderr).toContain('[ERROR] synthetic-application-failure');
}, 15_000);
