import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliCommand, sourceCommand } from './support/cli-command.ts';

test('the suite CLI matches source dispatch, exit and both streams', () => {
  const env = { ...process.env, KORTIX_NO_UPDATE_CHECK: '1', NO_COLOR: '1' };
  function run(command: string[], args: string[]) {
    const child = Bun.spawnSync([...command, ...args], { env });
    return [child.exitCode, child.stdout.toString(), child.stderr.toString()];
  }
  for (const args of [['--version'], ['not-a-kortix-command', '--json']]) {
    expect(run(cliCommand, args)).toEqual(run(sourceCommand, args));
  }
});

test('the runner owns its build, forwards filters and propagates build and test failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-runner-'));
  try {
    writeFileSync(join(dir, 'bun'), `#!/bin/bash
set -eu
case "$1" in
  build) echo "$KORTIX_TEST_CLI"; touch "$KORTIX_TEST_CLI"; exit "$BUILD_EXIT" ;;
  test) test -f "$KORTIX_TEST_CLI"; echo "$KORTIX_TEST_CLI"; echo "\${!#}"; exit 42 ;;
esac
`, { mode: 0o755 });
    for (const build of ['0', '17']) {
      const child = Bun.spawnSync(['bash', 'scripts/test.sh', '-t', 'two words'], {
        cwd: join(import.meta.dir, '../..'),
        env: { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, BUILD_EXIT: build, KORTIX_TEST_CLI: '/stale' },
      });
      const [binary, ...rest] = child.stdout.toString().trim().split('\n');
      expect(child.exitCode).toBe(build === '0' ? 42 : 17);
      expect(binary.startsWith(`${dir}/kortix-cli-test.`)).toBe(true);
      expect(rest).toEqual(build === '0' ? [binary, 'two words'] : []);
      expect(existsSync(binary)).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
