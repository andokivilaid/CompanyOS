import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// build.test.ts does the clean build under the tighter caller limit. Compare
// real compiler children with Node itself, not a machine-specific heap size.
test('publish and CI get the same compiler heap and explicit larger limits survive', () => {
  const { NODE_OPTIONS: _unset, ...env } = process.env;
  const heap = 'require("node:v8").getHeapStatistics().heap_size_limit';
  const probe = `
    import { runCompiler } from './scripts/compiler.mjs';
    runCompiler(process.execPath, ['-p', '${heap}'], process.cwd());
  `;
  const defaults = '--max-old-space-size=6144';
  const larger = '--max_old_space_size=8192 --max-semi-space-size=16';
  for (const options of [undefined, '--max-old-space-size=2048', larger]) {
    const actual = execFileSync('node', ['--input-type=module', '-e', probe], {
      cwd: resolve(import.meta.dir, '..'),
      env: options ? { ...env, NODE_OPTIONS: options } : env,
      encoding: 'utf8',
    });
    const expected = execFileSync('node', ['-p', heap], {
      env: { ...env, NODE_OPTIONS: options === larger ? larger : defaults },
      encoding: 'utf8',
    });
    expect(actual).toBe(expected);
  }
});
