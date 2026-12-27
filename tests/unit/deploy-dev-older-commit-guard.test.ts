import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { REPO_ROOT as root, readRepoFile, readWorkflow } from '../src/fixtures/repo';

/**
 * A Deploy Dev job never deploys a commit older than one dev already serves.
 *
 * 2026-12-13: `gh run rerun --failed` on an old run (a83dee87) sat queued
 * ~10 h. When it ran, dev served 9855db8c, one commit newer. It applied both
 * dev Terraform roots and rolled the gateway, the worker and the frontend from
 * the older commit. A rerun re-runs only the failed jobs: Detect changes had
 * passed on the first attempt and did not run again. So every job that changes
 * dev runs `.github/actions/refuse-older-commit` itself.
 */
const script = resolve(root, '.github/actions/refuse-older-commit/check.sh');
const RUN = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const OLDER = 'c'.repeat(40);
const URLS = ['https://dev-api.kortix.com/v1/health', 'https://gateway-dev.kortix.com/health/live', 'https://dev.kortix.com/api/health'];

/**
 * `curl` answers each health URL from STUB_API / STUB_GATEWAY / STUB_WEB (a
 * commit, or `down`). `gh api .../compare/<served>...<run>` answers
 * STUB_STATUS_<first 8 of served> (`fail` = GitHub refuses).
 */
const STUBS: Record<string, string> = {
  curl: String.raw`#!/usr/bin/env bash
url="$(printf '%s\n' "$@" | tail -n 1)"
printf 'curl %s\n' "$url" >>"$STUB_LOG"
case "$url" in
  *dev-api.kortix.com*) v="$STUB_API" ;;
  *gateway-dev.kortix.com*) v="$STUB_GATEWAY" ;;
  *dev.kortix.com*) v="$STUB_WEB" ;;
  *) echo "unexpected url $url" >&2; exit 2 ;;
esac
[ "$v" = down ] && { echo "curl: (22) The requested URL returned error: 502" >&2; exit 22; }
printf '{"ok":true,"commit":"%s"}' "$v"
`,
  gh: String.raw`#!/usr/bin/env bash
printf 'gh %s\n' "$*" >>"$STUB_LOG"
base="$(printf '%s' "$2" | sed 's|.*/compare/||; s|\.\.\..*||' | cut -c1-8)"
status="$(printenv "STUB_STATUS_$base" || true)"
[ "$status" = fail ] && { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
printf '%s\n' "$status"
`,
};

function run(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'refuse-older-commit-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  const log = join(dir, 'stub.log');
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      HOME: dir,
      STUB_LOG: log,
      GITHUB_REPOSITORY: 'example-org/example-repo',
      COMMIT: RUN,
      HEALTH_URLS: `${URLS.join('\n')}\n`,
      ALLOW_OLDER: 'false',
      STUB_API: RUN,
      STUB_GATEWAY: RUN,
      STUB_WEB: RUN,
      [`STUB_STATUS_${NEWER.slice(0, 8)}`]: 'behind',
      [`STUB_STATUS_${OLDER.slice(0, 8)}`]: 'ahead',
      ...env,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, gh: calls.filter((c) => c.startsWith('gh ')) };
}

describe('refuse-older-commit check.sh', () => {
  it('passes when every surface serves this commit, without asking GitHub', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.gh).toEqual([]);
    expect(r.stdout).not.toMatch(/^::(error|warning)/m);
  });

  it('passes when dev serves an older commit (the normal deploy)', () => {
    const r = run({ STUB_API: OLDER, STUB_GATEWAY: OLDER, STUB_WEB: OLDER });
    expect(r.status, r.stderr).toBe(0);
    expect(r.gh).toEqual([`gh api repos/example-org/example-repo/compare/${OLDER}...${RUN} --jq .status`]);
  });

  it('refuses a commit that is a strict ancestor of a served commit, naming both SHAs', () => {
    const r = run({ STUB_GATEWAY: NEWER });
    expect(r.status).toBe(1);
    const error = r.stdout.split('\n').find((l) => l.startsWith('::error title=Older than dev serves::'));
    expect(error).toContain(`This run deploys ${RUN}, but ${URLS[1]} serves ${NEWER}, which is newer.`);
    expect(error).toContain('Dispatch a new deploy at dev HEAD instead of rerunning an old run');
    expect(error).toContain('gh workflow run deploy-dev.yml --repo example-org/example-repo -f surface=changed');
    expect(error).toContain('-f allow_older=true');
  });

  it('asks GitHub once per distinct served commit', () => {
    const r = run({ STUB_API: NEWER, STUB_GATEWAY: NEWER, STUB_WEB: NEWER });
    expect(r.status).toBe(1);
    expect(r.gh).toHaveLength(1);
    expect(r.stdout.match(/^::error /gm)).toHaveLength(3);
  });

  it('turns the refusal into a warning with allow_older', () => {
    const r = run({ STUB_API: NEWER, ALLOW_OLDER: 'true' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`::warning title=Deploying an older commit::allow_older is set. This run deploys ${RUN}, and ${URLS[0]} serves ${NEWER}, which is newer.`);
    expect(r.stdout).not.toMatch(/^::error/m);
  });

  it('never blocks on a /health that cannot be read', () => {
    const r = run({ STUB_API: 'down', STUB_GATEWAY: 'down', STUB_WEB: 'not-a-sha' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.match(/^::warning title=Older-commit guard::Could not read the served commit from /gm)).toHaveLength(3);
    expect(r.gh).toEqual([]);
  });

  it('never blocks when GitHub cannot compare the commits', () => {
    const r = run({ STUB_API: NEWER, [`STUB_STATUS_${NEWER.slice(0, 8)}`]: 'fail' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`::warning title=Older-commit guard::GitHub could not compare ${RUN.slice(0, 10)} with ${NEWER.slice(0, 10)}`);
  });

  it('passes a served commit on another line of history (diverged)', () => {
    const r = run({ STUB_WEB: NEWER, [`STUB_STATUS_${NEWER.slice(0, 8)}`]: 'diverged' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses a malformed commit as a workflow bug', () => {
    const r = run({ COMMIT: 'dev' });
    expect(r.status).toBe(2);
  });
});

/** The text of one job: from `  <id>:` to the next job. */
const jobBlock = (workflow: string, jobId: string): string => {
  const start = workflow.indexOf(`\n  ${jobId}:\n`);
  expect(start, `job ${jobId} is missing`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
};

describe('deploy-dev.yml runs the guard in every job that changes dev', () => {
  const workflow = readWorkflow('deploy-dev.yml');
  const jobs = [...workflow.slice(workflow.indexOf('\njobs:\n')).matchAll(/\n {2}([a-z][a-z0-9-]*):\n/g)].map((m) => m[1]);
  const GUARD = /- name: Refuse a commit older than dev serves\n(?: +#.*\n)* +uses: \.\/(?:\.aws-env\/)?\.github\/actions\/refuse-older-commit\n +with:\n +allow-older: \$\{\{ inputs\.allow_older \}\}\n/;
  // Jobs that change nothing dev serves: checks, signatures and comments.
  const READ_ONLY = ['typecheck-deploy-tree', 'supply-chain', 'verify-gateway-dev-parity', 'verify-web-dev', 'build-cli', 'announce-live'];
  const TERRAFORM = ['terraform-dev-api', 'terraform-dev'];
  // A step that writes an image tag, an ECS service, the database, a Worker,
  // DNS or the CLI channel.
  const WRITE = /build-push-action|ecs-deploy\.sh|imagetools create|docker-hub-copy|prepare-migrate|publish-web-dns|wrangler|gh release/;
  // The guard runs before the job holds any credential, too.
  const FIRST_CHANGE = new RegExp(`configure-aws-credentials|docker-hub-cache|${WRITE.source}`);
  /** A job's steps without comment lines. */
  const stepsOf = (job: string) => {
    const text = jobBlock(workflow, job);
    const at = text.indexOf('\n    steps:\n');
    return at === -1 ? '' : text.slice(at).split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  };

  it('finds the jobs (guards the checks below from passing vacuously)', () => {
    expect(jobs.length).toBeGreaterThanOrEqual(25);
    expect(jobs).toEqual(expect.arrayContaining([...READ_ONLY, ...TERRAFORM, 'deploy-api-ecs', 'docker-hub-copy-api']));
  });

  it('has the allow_older input, a boolean that defaults to false', () => {
    expect(workflow).toMatch(/\n {6}allow_older:\n {8}description: >-\n(?: {10}.*\n)+ {8}type: boolean\n {8}required: true\n {8}default: false\n/);
  });

  it('every job that is not read-only runs the guard before its first change', () => {
    const missing: string[] = [];
    for (const job of jobs) {
      if (READ_ONLY.includes(job) || TERRAFORM.includes(job)) continue;
      const steps = stepsOf(job);
      const guard = steps.search(GUARD);
      const firstChange = steps.search(FIRST_CHANGE);
      if (guard === -1 || (firstChange !== -1 && firstChange < guard)) missing.push(job);
    }
    expect(missing).toEqual([]);
  });

  it('the read-only jobs change nothing', () => {
    for (const job of READ_ONLY) expect(stepsOf(job), job).not.toMatch(WRITE);
  });

  it('both dev Terraform roots run the guard inside terraform-apply.yml', () => {
    for (const job of TERRAFORM) {
      expect(jobBlock(workflow, job), job).toContain('      refuse_older_commit: ${{ !inputs.allow_older }}\n');
    }
    const apply = readWorkflow('terraform-apply.yml');
    expect(apply).toMatch(/\n {6}refuse_older_commit:\n(?: {8}.*\n)+? {8}default: false\n {8}type: boolean\n/);
    const guard = apply.indexOf('- name: Refuse a commit older than dev serves\n        if: inputs.refuse_older_commit\n        uses: ./.github/actions/refuse-older-commit\n');
    expect(guard).toBeGreaterThan(-1);
    // Before any credential is minted.
    expect(guard).toBeLessThan(apply.indexOf('uses: aws-actions/configure-aws-credentials'));
  });

  it('reads the same health URLs that Detect changes diffs against', () => {
    const action = readRepoFile('.github/actions/refuse-older-commit/action.yml');
    for (const url of URLS) {
      expect(jobBlock(workflow, 'detect-changes')).toContain(`read_commit ${url}`);
      expect(action).toContain(`      ${url}\n`);
    }
  });

  it('documents the dev rollback path: a revert, never a rerun', () => {
    const skill = readRepoFile('.agents/skills/kortix-rollback/SKILL.md');
    expect(skill).toContain('## 8. Dev: roll back with a revert, never with a rerun');
    expect(skill).toContain('`.github/actions/refuse-older-commit`');
    expect(skill).toContain('`-f allow_older=true`');
  });
});
