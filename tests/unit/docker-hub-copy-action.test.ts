import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { REPO_ROOT as root } from '../src/fixtures/repo';

/**
 * Drives the REAL `.github/actions/docker-hub-copy/copy.sh` with stubbed
 * `docker` and `sleep` first on PATH (jq is real). `sleep` only logs its
 * argument: the retry schedule is checked without waiting 7 minutes.
 * `STUB_CREATE_FAILS=<n>` makes the first n `imagetools create` calls answer
 * like Docker Hub's pull/push limit.
 */
const script = resolve(root, '.github/actions/docker-hub-copy/copy.sh');
const SOURCE = '123456789012.dkr.ecr.eu-central-1.amazonaws.com/kortix-dev/api:dev-0a1b2c3d';
const DIGEST = 'sha256:' + 'e'.repeat(64);
const TOKEN = 'stub-docker-hub-token';

const STUBS: Record<string, string> = {
  docker: String.raw`#!/usr/bin/env bash
case "$1 $2 $3" in
  "login --username stub-user")
    printf 'docker %s | stdin=%s\n' "$*" "$(cat)" >>"$STUB_LOG"
    echo "Login Succeeded" ;;
  "buildx imagetools inspect")
    printf 'docker %s\n' "$*" >>"$STUB_LOG"
    [ "$STUB_INSPECT_FAIL" = 1 ] && { echo "ERROR: $4: not found" >&2; exit 1; }
    printf '{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"%s"}\n' "$STUB_DIGEST" ;;
  "buildx imagetools create")
    printf 'docker %s\n' "$*" >>"$STUB_LOG"
    n=$(( $(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$STUB_COUNT"
    if [ "$n" -le "$STUB_CREATE_FAILS" ]; then
      echo "ERROR: failed to push docker.io/kortix/kortix-api:dev-latest: unexpected status from HEAD request: 429 Too Many Requests" >&2
      exit 1
    fi
    for a in "$@"; do [ "$prev" = --tag ] && echo "pushing $STUB_DIGEST to docker.io/$a"; prev="$a"; done ;;
  *) echo "unexpected docker call: $*" >&2; exit 2 ;;
esac
`,
  sleep: String.raw`#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >>"$STUB_LOG"
`,
};

function run(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docker-hub-copy-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  const log = join(dir, 'stub.log');
  const summary = join(dir, 'summary.md');
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      HOME: dir,
      STUB_LOG: log,
      STUB_COUNT: join(dir, 'create-count'),
      STUB_DIGEST: DIGEST,
      STUB_CREATE_FAILS: '0',
      STUB_INSPECT_FAIL: '0',
      GITHUB_STEP_SUMMARY: summary,
      SOURCE,
      TARGETS: 'kortix/kortix-api:dev-0a1b2c3d\n  kortix/kortix-api:dev-latest  \n',
      DOCKERHUB_USERNAME: 'stub-user',
      DOCKERHUB_TOKEN: TOKEN,
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
    summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
  };
}

const creates = (calls: string[]) => calls.filter((c) => c.startsWith('docker buildx imagetools create'));
const sleeps = (calls: string[]) => calls.filter((c) => c.startsWith('sleep '));
const BY_DIGEST = `123456789012.dkr.ecr.eu-central-1.amazonaws.com/kortix-dev/api@${DIGEST}`;

describe('docker-hub-copy copy.sh', () => {
  it('copies the ECR image by digest to every Docker Hub tag in one call', () => {
    const r = run();

    expect(r.status, r.stderr).toBe(0);
    expect(creates(r.calls)).toEqual([
      `docker buildx imagetools create --tag kortix/kortix-api:dev-0a1b2c3d --tag kortix/kortix-api:dev-latest ${BY_DIGEST}`,
    ]);
    // The token goes in on stdin, never as an argument or to stdout.
    expect(r.calls).toContain(`docker login --username stub-user --password-stdin docker.io | stdin=${TOKEN}`);
    expect(r.stdout).not.toContain(TOKEN);
    expect(r.stdout).toContain(`pushing ${DIGEST} to docker.io/kortix/kortix-api:dev-latest`);
    expect(r.stdout).toContain(`kortix/kortix-api:dev-0a1b2c3d -> ${DIGEST}`);
    expect(r.stdout).not.toContain('::warning');
    expect(sleeps(r.calls)).toEqual([]);
    expect(r.summary).toContain(`done, ${DIGEST}`);
  });

  it('retries a 429 after 60 s, then 120 s, and succeeds on the third attempt', () => {
    const r = run({ STUB_CREATE_FAILS: '2' });

    expect(r.status, r.stderr).toBe(0);
    expect(creates(r.calls)).toHaveLength(3);
    expect(sleeps(r.calls)).toEqual(['sleep 60', 'sleep 120']);
    expect(r.stdout).toContain('Attempt 1/4 failed: ERROR: failed to push');
    expect(r.stdout).toContain('429 Too Many Requests');
    expect(r.stdout).not.toContain('::warning');
    // One login serves every attempt.
    expect(r.calls.filter((c) => c.startsWith('docker login'))).toHaveLength(1);
  });

  it('ends with a warning and exit 0 after 4 refused attempts (60/120/240 s apart)', () => {
    const r = run({ STUB_CREATE_FAILS: '99' });

    expect(r.status, r.stderr).toBe(0);
    expect(creates(r.calls)).toHaveLength(4);
    expect(sleeps(r.calls)).toEqual(['sleep 60', 'sleep 120', 'sleep 240']);
    const warning = r.stdout.split('\n').find((l) => l.startsWith('::warning title=Docker Hub copy failed::'));
    expect(warning).toContain('Docker Hub refused 4 attempts. The last said: ERROR: failed to push');
    // The hand-repair command names the exact digest.
    expect(warning).toContain(
      `Copy by hand: docker buildx imagetools create --tag kortix/kortix-api:dev-0a1b2c3d --tag kortix/kortix-api:dev-latest ${BY_DIGEST}`,
    );
    expect(r.summary).toContain('failed (Docker Hub refused 4 attempts.');
  });

  it('warns without touching Docker Hub when the ECR image cannot be read', () => {
    const r = run({ STUB_INSPECT_FAIL: '1' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^::warning title=Docker Hub copy failed::Cannot read .*kortix-dev\/api:dev-0a1b2c3d/m);
    expect(r.calls.filter((c) => c.startsWith('docker login'))).toEqual([]);
    expect(creates(r.calls)).toEqual([]);
  });

  it('warns without a copy when the Docker Hub credentials are missing', () => {
    const r = run({ DOCKERHUB_TOKEN: '' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('::warning title=Docker Hub copy failed::DOCKERHUB_USERNAME or DOCKERHUB_TOKEN is not set.');
    expect(creates(r.calls)).toEqual([]);
  });

  it.each([
    ['a target outside kortix/kortix-*', { TARGETS: 'library/node:dev' }],
    ['no target', { TARGETS: '\n \n' }],
    ['no source', { SOURCE: '' }],
  ])('fails on a workflow bug: %s', (_name, env) => {
    const r = run(env);

    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^::error::docker-hub-copy: /m);
    expect(r.calls).toEqual([]);
  });
});
