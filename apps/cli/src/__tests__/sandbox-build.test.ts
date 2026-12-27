import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Exercise the real shell entry point without downloading cross-compilers.
// Only the external compiler and host probe are fixtures; build.sh is unmodified.
const buildScript = resolve(import.meta.dir, '../../scripts/build.sh');

function build(target: string, host: string, help: string, version = '', failures = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-build-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'bin'));
    symlinkSync(buildScript, join(dir, 'scripts/build.sh'));
    const executable = (name: string, body: string) => writeFileSync(join(dir, 'bin', name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    executable('uname', 'printf "%s\\n" "$HOST"');
    executable('sleep', ':');
    executable('bun', `
case "$1 $2" in
  'build --help') printf '%s\\n' "$HELP" ;;
  'build --compile')
    printf '%s\\n' "$@" >> args
    count=0; if [[ -f attempts ]]; then count=$(cat attempts); fi
    count=$((count + 1)); echo "$count" > attempts
    if (( count <= FAILURES )); then exit 1; fi
    printf 'compiled fixture\\n' > dist/kortix ;;
  'run ../../packages/starter/scripts/generate-embedded.ts') touch starter ;;
  'run scripts/sandbox-runtime-attestation.ts')
    case "$3" in
      print-source) echo fixture-source ;;
      write) printf '%s\\n' "$5" "$6" "$7" > "$4" ;;
      *) exit 99 ;;
    esac ;;
  *) exit 98 ;;
esac`);
    const result = spawnSync('bash', ['scripts/build.sh'], {
      cwd: dir,
      env: { PATH: `${dir}/bin:/usr/bin:/bin`, BUN_COMPILE_TARGET: target, KORTIX_CLI_VERSION: version, HOST: host, HELP: help, FAILURES: String(failures) },
      encoding: 'utf8',
      timeout: 5000,
    });
    const file = (name: string) => {
      try { return readFileSync(join(dir, name), 'utf8'); } catch { return ''; }
    };
    return { status: result.status, stderr: result.stderr, args: file('args').trim().split('\n'), attempts: Number(file('attempts')), version: file('dist/kortix.version'), attestation: file('dist/kortix-connectors-runtime.attestation.json'), binary: file('dist/kortix'), starter: existsSync(join(dir, 'starter')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('native Linux x64 build uses shallow ESM bytecode and preserves stamped artifacts through retry', () => {
  const result = build('bun-linux-x64', 'Linux x86_64', '--bytecode-depth=<val>', '1.2.3', 1);
  expect(result.status).toBe(0);
  expect(result.attempts).toBe(2);
  for (const arg of ['--bytecode', '--format=esm', '--bytecode-depth=0', '--minify-whitespace', '--target=bun-linux-x64', '--define', 'process.env.KORTIX_CLI_VERSION="1.2.3"']) {
    expect(result.args.filter(value => value === arg)).toHaveLength(2);
  }
  expect(result.version).toBe('1.2.3\n');
  expect(result.attestation).toBe('dist/kortix\nfixture-source\nbun-linux-x64\n');
  expect(result.binary).toBe('compiled fixture\n');
  expect(result.starter).toBe(true);
});

test('the default native target remains usable without a version stamp', () => {
  const result = build('', 'Linux x86_64', '--bytecode-depth');
  expect(result.status).toBe(0);
  expect(result.args).toContain('--bytecode-depth=0');
  expect(result.args).not.toContain('--define');
  expect(result.version).toBe('dev\n');
});

test.each([
  ['bun-linux-x64', 'Linux x86_64', '--bytecode'],
  ['bun-linux-arm64', 'Linux x86_64', '--bytecode-depth'],
  ['bun-darwin-x64', 'Linux x86_64', '--bytecode-depth'],
  ['bun-darwin-arm64', 'Darwin arm64', '--bytecode-depth'],
  ['bun-linux-x64', 'Darwin arm64', '--bytecode-depth'],
  ['bun-linux-x64', 'Linux aarch64', '--bytecode-depth'],
])('build target %s on %s with compiler help %s retains the ordinary compiler path', (target, host, help) => {
  const result = build(target, host, help);
  expect(result.status).toBe(0);
  expect(result.args).toContain(`--target=${target}`);
  expect(result.args).not.toContain('--bytecode');
  expect(result.version).toBe('dev\n');
  expect(result.attestation).toBe(`dist/kortix\nfixture-source\n${target}\n`);
});

test('unsupported targets never compile and exhausted retries publish no sidecars', () => {
  const rejected = build('invalid', 'Linux x86_64', '--bytecode-depth');
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain('Unsupported Bun compile target');
  expect(rejected.attempts).toBe(0);
  const failed = build('bun-linux-x64', 'Linux x86_64', '--bytecode-depth', '', 4);
  expect(failed.status).toBe(1);
  expect(failed.attempts).toBe(4);
  expect(failed.stderr).toContain('failed after 4 attempts');
  expect(failed.version).toBe('');
  expect(failed.attestation).toBe('');
});
