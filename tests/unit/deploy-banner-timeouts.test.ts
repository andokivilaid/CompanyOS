import { describe, expect, it } from 'vitest';
import { ROLLOUT_NOTICE_MAX_AGE_MS } from '../../packages/shared/src/rollout-notice';
import { readWorkflow as read } from '../src/fixtures/repo';

/** Split a workflow into `{ jobId: text }` using the 2-space job keys under `jobs:`. */
function jobs(source: string): Record<string, string> {
  const lines = source.split('\n');
  const start = lines.indexOf('jobs:');
  const out: Record<string, string> = {};
  let id = '';
  for (const line of lines.slice(start + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      id = m[1];
      out[id] = '';
    } else if (id) out[id] += `${line}\n`;
  }
  return out;
}

/**
 * Incident 2026-10-11: a failed Deploy Prod left the CRITICAL "Release in
 * progress" banner up 8 h 27 min, because the lowering job ran only on success.
 */
describe('deploy-prod rollout banner', () => {
  const all = jobs(read('deploy-prod.yml'));

  it('lowers the banner on success, failure and cancel', () => {
    const off = all['maintenance-banner-off'];
    expect(off).toMatch(/^ {4}if: \$\{\{ always\(\) \}\}$/m);
    expect(off).toMatch(/needs: \[[^\]]*maintenance-banner-on[^\]]*\]/);
    expect(off).toMatch(/needs: \[[^\]]*deploy-ecs[^\]]*\]/);
  });

  it('raises the banner only after the same gates as deploy-ecs', () => {
    const on = all['maintenance-banner-on'];
    for (const gate of ['retag-images', 'verify-image-commits', 'migrate-db', 'terraform-prod-api']) {
      expect(on).toMatch(new RegExp(`needs: \\[[^\\]]*\\b${gate}\\b[^\\]]*\\]`));
    }
    expect(on).toContain("needs.migrate-db.result == 'success'");
  });

  it('never fails the run when the database is unreachable', () => {
    expect(all['maintenance-banner-on']).toMatch(/Raise rollout banner\n\s+if: [^\n]+\n\s+continue-on-error: true/);
    expect(all['maintenance-banner-off']).toMatch(/Lower rollout banner\n\s+if: [^\n]+\n\s+continue-on-error: true/);
  });

  // KRTX-5520: the admin write PUT /v1/system/maintenance refuses every token
  // without TOTP (#13938), so a CI token there fails both steps. The jobs write
  // the row with the prod database credential instead; integration-ci-rollout-notice.test.ts
  // proves the script against the row the API reads.
  it('writes the notice with the prod database credential, never through the admin API', () => {
    for (const [job, command] of [
      ['maintenance-banner-on', 'bun scripts/ci-rollout-notice.ts on '],
      ['maintenance-banner-off', 'bun scripts/ci-rollout-notice.ts off'],
    ]) {
      expect(all[job]).toContain('DATABASE_URL=kortix-prod-env:DATABASE_URL?');
      expect(all[job]).toContain(command);
      expect(all[job]).not.toMatch(/MAINTENANCE_TOKEN|api\/maintenance/);
    }
  });

  it('readers keep a rollout notice longer than the longest raise-to-lower path', () => {
    // The roll after the raise, then the lower: the notice must not expire mid-rollout.
    const path = ['deploy-ecs', 'verify-live-version', 'deploy-web-vercel', 'frontend-auth-proof', 'maintenance-banner-off'];
    const minutes = path.reduce((sum, job) => sum + Number(/^ {4}timeout-minutes: (\d+)$/m.exec(all[job])?.[1]), 0);
    expect(minutes).toBeGreaterThan(0);
    expect(ROLLOUT_NOTICE_MAX_AGE_MS).toBeGreaterThan(minutes * 60_000);
  });
});

describe('deploy workflows bound every job', () => {
  for (const name of [
    'deploy-prod.yml',
    'deploy-staging.yml',
    'deploy-dev.yml',
    'build-staging.yml',
    'rollback-prod.yml',
    'promote.yml',
    'deploy-preview.yml',
  ]) {
    it(`${name}: every non-reusable job sets timeout-minutes`, () => {
      const missing = Object.entries(jobs(read(name)))
        .filter(([, text]) => !/^ {4}uses:/m.test(text))
        .filter(([, text]) => !/^ {4}timeout-minutes: \d+$/m.test(text))
        .map(([id]) => id);
      expect(missing).toEqual([]);
    });
  }
});

/** The API and gateway roll read nothing the web Terraform root creates. */
describe('web Terraform root does not gate the API roll', () => {
  const needsOf = (text: string) => /^ {4}needs: \[([^\]]*)\]/m.exec(text)?.[1] ?? '';

  it('dev: deploy-api-ecs skips terraform-dev, deploy-web-ecs waits for it', () => {
    const all = jobs(read('deploy-dev.yml'));
    expect(needsOf(all['deploy-api-ecs']).split(', ')).not.toContain('terraform-dev');
    expect(needsOf(all['deploy-web-ecs']).split(', ')).toContain('terraform-dev');
  });
});

/**
 * 2026-10-12: staging rolled web only after the API and gateway (7.4 + 3.5 min
 * serial). Staging now rolls them in parallel; prod deploys web only after
 * verify-live-version proves the API serves the release.
 */
describe('web rollout order', () => {
  const needs = (job: string) => /^ {4}needs: \[(.*)\]$/m.exec(job)?.[1].split(', ') ?? [];

  it('staging rolls web in parallel with the API, and verify still waits for the API', () => {
    const staging = jobs(read('deploy-staging.yml'));
    expect(needs(staging['deploy-web-vercel'])).not.toContain('deploy-ecs');
    expect(needs(staging.verify)).toContain('deploy-ecs');
    expect(needs(staging['promote-staging-channel'])).toContain('verify');
  });

  it('prod keeps web after the API roll', () => {
    const prod = jobs(read('deploy-prod.yml'));
    expect(needs(prod['deploy-web-vercel'])).toContain('verify-live-version');
    expect(needs(prod['verify-live-version'])).toContain('deploy-ecs');
  });
});
