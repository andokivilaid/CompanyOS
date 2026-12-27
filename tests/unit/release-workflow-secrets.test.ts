import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { readWorkflow } from '../src/fixtures/repo';

// The release workflow runs on the release pull request into `prod` and on a
// trusted `workflow_dispatch`. The pull request tree is untrusted code, so a
// pull_request run must hold no staging credential: the deployed jobs that read
// staging credentials run only on the trusted dispatch path.
const release = readWorkflow('tests-release.yml');

/** Top-level `jobs:` entries as { name, text }, split on two-space keys. */
function jobsOf(text: string): { name: string; text: string }[] {
  const body = text.slice(text.search(/^jobs:\n/m));
  const heads = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\n/gm)];
  return heads.map((m, i) => ({
    name: m[1],
    text: body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : undefined),
  }));
}

const jobs = jobsOf(release);
const credentialJobs = jobs.filter(
  (job) =>
    job.text.includes('uses: ./.aws-env/.github/actions/aws-env') ||
    job.text.includes('kortix-staging-env') ||
    /^ {4}id-token: write/m.test(job.text),
);

function jobIf(name: string): string {
  const job = jobs.find((j) => j.name === name);
  expect(job, `job "${name}" is missing`).toBeDefined();
  return /^ {4}if: (.+)$/m.exec(job!.text)?.[1] ?? '';
}

function stepRun(jobText: string, name: string): string {
  const marker = `      - name: ${name}\n`;
  const start = jobText.indexOf(marker);
  expect(start, `step "${name}" is missing`).toBeGreaterThan(-1);
  const after = jobText.slice(start + marker.length);
  const run = '        run: |\n';
  const runAt = after.indexOf(run);
  expect(runAt, `step "${name}" has no run block`).toBeGreaterThan(-1);
  const out: string[] = [];
  for (const line of after.slice(runAt + run.length).split('\n')) {
    if (line !== '' && !line.startsWith('          ')) break;
    out.push(line.startsWith('          ') ? line.slice(10) : line);
  }
  return out.join('\n');
}

type Gate = { event: string; api: string; browser: string; contract: string; crypto: string; lanes: string };

function runReleaseGate(gate: Gate) {
  const job = jobs.find((j) => j.name === 'release-gate');
  expect(job).toBeDefined();
  const script = stepRun(job!.text, 'Require every deployed job to pass')
    .replace('${{ github.event_name }}', gate.event)
    .replace('${{ needs.api.result }}', gate.api)
    .replace('${{ needs.browser.result }}', gate.browser)
    .replace('${{ needs.contract.result }}', gate.contract)
    .replace('${{ needs.classical-crypto.result }}', gate.crypto)
    .replace('${{ vars.RELEASE_BROWSER_LANES }}', gate.lanes);
  return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], {
    encoding: 'utf8',
  });
}

describe('release workflow staging credentials', () => {
  it('reads staging credentials only in workflow_dispatch jobs', () => {
    expect(credentialJobs.map((job) => job.name).sort()).toEqual([
      'api',
      'browser',
      'sweep-after',
      'sweep-before',
    ]);
    for (const job of credentialJobs) {
      expect(jobIf(job.name), job.name).toContain("github.event_name == 'workflow_dispatch'");
    }
  });

  it('gives a pull_request-triggered job no staging credential and no OIDC token', () => {
    const reachableOnPr = jobs.filter(
      (job) => !jobIf(job.name).includes("github.event_name == 'workflow_dispatch'"),
    );
    expect(reachableOnPr.map((job) => job.name)).toEqual([
      'contract',
      'classical-crypto',
      'release-gate',
      'request-rerun',
    ]);
    for (const job of reachableOnPr) {
      expect(job.text, job.name).not.toContain('aws-env');
      expect(job.text, job.name).not.toContain('kortix-staging-env');
      expect(job.text, job.name).not.toContain('kortix-ci-env');
      expect(job.text, job.name).not.toMatch(/^ {4}id-token: write/m);
    }
  });

  it('still runs the secret-backed deployed tests on the trusted dispatch path', () => {
    const api = credentialJobs.find((job) => job.name === 'api')!.text;
    expect(api).toContain('KE2E_SUPABASE_SERVICE_ROLE_KEY=kortix-staging-env:SUPABASE_SERVICE_ROLE_KEY');
    expect(api).toContain('pnpm test -- --target-api-full');
    const browser = credentialJobs.find((job) => job.name === 'browser')!.text;
    expect(browser).toContain(
      'pnpm test -- --target-browser-full --browser-shard=${{ matrix.shard }}/4',
    );
    const sweepAfter = credentialJobs.find((job) => job.name === 'sweep-after')!.text;
    expect(sweepAfter).toContain('bun tests/bin/ke2e.ts gc --run-id');
  });

  it('reads credentials after the trusted checkout and never checks out pull request code', () => {
    for (const job of credentialJobs) {
      const checkoutAt = job.text.indexOf('actions/checkout');
      const credentialsAt = job.text.indexOf('uses: ./.aws-env/.github/actions/aws-env');
      expect(checkoutAt, job.name).toBeGreaterThan(-1);
      expect(credentialsAt, job.name).toBeGreaterThan(checkoutAt);
      expect(job.text, job.name).not.toContain('github.event.pull_request');
    }
  });

  it('accepts skipped staging jobs only on a pull request and requires them on dispatch', () => {
    const base: Gate = {
      event: 'pull_request',
      api: 'skipped',
      browser: 'skipped',
      contract: 'success',
      crypto: 'success',
      lanes: '',
    };
    expect(runReleaseGate(base).status).toBe(0);

    // Secret-backed jobs must not have run on a pull request.
    expect(runReleaseGate({ ...base, api: 'success' }).status).not.toBe(0);
    expect(runReleaseGate({ ...base, browser: 'success' }).status).not.toBe(0);
    expect(runReleaseGate({ ...base, contract: 'failure' }).status).not.toBe(0);

    const dispatch: Gate = {
      event: 'workflow_dispatch',
      api: 'success',
      browser: 'skipped',
      contract: 'success',
      crypto: 'success',
      lanes: '',
    };
    expect(runReleaseGate(dispatch).status).toBe(0);
    expect(runReleaseGate({ ...dispatch, api: 'failure' }).status).not.toBe(0);
    expect(runReleaseGate({ ...dispatch, browser: 'failure', lanes: 'on' }).status).not.toBe(0);
  });
});
