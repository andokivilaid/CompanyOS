import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '../..');

// The `run: |` body of promote.yml's "Plan the promotion" step, dedented.
const planScript = (): string => {
  const lines = readFileSync(resolve(root, '.github/workflows/promote.yml'), 'utf8').split('\n');
  const step = lines.indexOf('      - name: Plan the promotion');
  expect(step, 'the plan step is missing').toBeGreaterThan(-1);
  const run = lines.indexOf('        run: |', step);
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=ci@example.test', '-c', 'user.name=ci', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

// A bare origin with dev, staging and prod, and a clone in `work`.
const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'promote-plan-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '--bare', 'origin.git');
  git(dir, 'init', '-q', '-b', 'dev', 'work');
  const work = join(dir, 'work');
  git(work, 'remote', 'add', 'origin', join(dir, 'origin.git'));
  git(work, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'dev', 'dev:staging', 'dev:prod');
  const commitOnDev = (message: string) => {
    git(work, 'switch', '-q', 'dev');
    git(work, 'commit', '-q', '--allow-empty', '-m', message);
    git(work, 'push', '-q', 'origin', 'dev');
    return git(work, 'rev-parse', 'HEAD');
  };
  // What Promote's merge step leaves behind: promote/dev-<sha10> merged into staging.
  const mergeIntoStaging = (sha: string) => {
    git(work, 'fetch', '-q', 'origin');
    git(work, 'switch', '-q', '--detach', 'origin/staging');
    git(work, 'merge', '-q', '--no-ff', sha, '-m', 'Merge promote');
    git(work, 'push', '-q', 'origin', 'HEAD:staging');
    return git(work, 'rev-parse', 'HEAD');
  };
  const plan = (env: { sha: string; attempt: number; mergedPr: string }) => {
    const bin = join(dir, 'bin');
    execFileSync('mkdir', ['-p', bin]);
    // `gh pr list ... --jq '.[0].mergeCommit.oid // empty'` answers the merge commit.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "${env.mergedPr}"\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const out = join(dir, `out-${env.attempt}`);
    writeFileSync(out, '');
    const log = execFileSync('bash', ['-euo', 'pipefail', '-c', planScript()], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_REF: 'refs/heads/dev',
        GITHUB_SHA: env.sha,
        GITHUB_RUN_ATTEMPT: String(env.attempt),
        INPUT_REF: 'dev',
        IN_TITLE: 'title',
        IN_NOTES: 'notes',
        DRY_RUN: 'false',
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(out, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('=', 2) as [string, string]),
    );
    return { log, outputs };
  };
  return { commitOnDev, mergeIntoStaging, plan };
};

describe('Promote plan: ref=dev promotes the dispatch commit', () => {
  test('a re-run after dev moved resumes the merge its first attempt made', () => {
    const repo = fixture();
    const promoted = repo.commitOnDev('candidate');
    const merge = repo.mergeIntoStaging(promoted);
    repo.commitOnDev('merged into dev after the dispatch');

    const { log, outputs } = repo.plan({ sha: promoted, attempt: 2, mergedPr: merge });

    expect(log).toContain(`this run promotes its dispatch commit ${promoted.slice(0, 10)}`);
    expect(outputs.resume_sha).toBe(merge);
    expect(outputs.source_sha).toBe(merge);
    expect(outputs.sha).toBeUndefined();
  });

  test('a first attempt on the dev tip plans the dev leg for that tip', () => {
    const repo = fixture();
    const tip = repo.commitOnDev('candidate');

    const { log, outputs } = repo.plan({ sha: tip, attempt: 1, mergedPr: '' });

    expect(log).not.toContain('promotes its dispatch commit');
    expect(outputs.dev_leg).toBe('true');
    expect(outputs.sha).toBe(tip);
    expect(outputs.branch).toBe(`promote/dev-${tip.slice(0, 10)}`);
  });
});
