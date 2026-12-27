import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Exercise the actual npm artifact pipeline: compiling source alone misses
// collisions between private package root and subpath imports during vendoring.
test('the publishable UI artifact builds and its Node entry points load', async () => {
  // A CI runner's 2 GB heap, set by the caller: the build must still bring its own heap.
  const process = Bun.spawn(['node', 'scripts/build.mjs'], {
    cwd: resolve(import.meta.dir, '..'),
    env: { ...Bun.env, NODE_OPTIONS: '--max-old-space-size=2048' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  expect(stdout).toContain('export targets present');
}, 300_000);

// dist/ (except the committed styles.css) exists only after the build above.
test('every publishConfig target exists after the build', () => {
  const packageRoot = resolve(import.meta.dir, '..');
  const pkg: {
    publishConfig: {
      main: string;
      types: string;
      exports: Record<string, string | { types: string; import: string }>;
    };
  } = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'));
  const targets = [
    pkg.publishConfig.main,
    pkg.publishConfig.types,
    ...Object.values(pkg.publishConfig.exports).flatMap((e) =>
      typeof e === 'string' ? [e] : [e.types, e.import],
    ),
  ];
  expect(targets.filter((t) => !existsSync(resolve(packageRoot, t)))).toEqual([]);
});
