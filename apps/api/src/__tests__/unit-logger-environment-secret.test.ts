/**
 * ECS hands the API its secrets as one JSON blob (`KORTIX_ENV_JSON`), expanded
 * by `hydrateEnvironmentSecret`. The logger reads `BETTERSTACK_API_LOG_TOKEN`,
 * `BETTERSTACK_API_LOG_HOST` and `LOG_LEVEL` once, when its module loads.
 *
 * Release 0.16.12 (2026-12-03) put an import above `./environment-secret` in
 * `src/index.ts`. That import loaded the logger before the blob was expanded,
 * so every web process ran without the Better Stack token and shipped no log
 * line (no `Request completed:`, no web warn or error) until the fix. The worker
 * entry kept the right order and kept shipping, which hid the gap.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const API_ROOT = new URL('../..', import.meta.url).pathname;

test('the logger reads settings from KORTIX_ENV_JSON even when it loads first', () => {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    KORTIX_ENV_JSON: JSON.stringify({ LOG_LEVEL: 'error' }),
  };
  const run = Bun.spawnSync(
    [process.execPath, '-e', "const { logger } = await import('./src/lib/logger.ts'); logger.info('probe-info-line'); logger.error('probe-error-line');"],
    { cwd: API_ROOT, env, stdout: 'pipe', stderr: 'pipe' },
  );
  const out = run.stdout.toString() + run.stderr.toString();
  expect(run.exitCode, out).toBe(0);
  expect(out).toContain('probe-error-line');
  // LOG_LEVEL=error came only from the blob: an info line proves the logger read env before hydration.
  expect(out).not.toContain('probe-info-line');
});

test('each API entry expands the secret blob before any other import', () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  for (const entry of ['src/index.ts', 'src/worker.ts']) {
    const imports = transpiler.scanImports(readFileSync(`${API_ROOT}${entry}`, 'utf8'));
    expect(imports[0]?.path, `${entry}: first import`).toBe('./environment-secret');
  }
});
