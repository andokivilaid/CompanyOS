import { readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile } from '../src/fixtures/repo';

// A Worker that no workflow deploys keeps serving the code it was first
// deployed with: until 2026-12-05 a merged fix to the preview Worker reached
// no preview, and the hole it closed stayed live on dev, staging and prod.
const MANUAL: Record<string, string> = {
  // Sits in front of prod Supabase auth; FREEZE is set per data move. A person deploys it.
  'supabase-keyswap': 'prod auth switch, deployed by hand with wrangler',
};

const workersDir = resolve(REPO_ROOT, 'infra/cloudflare/workers');
const workers = readdirSync(workersDir).filter((name) => existsSync(resolve(workersDir, name, 'wrangler.toml')));
const workflowsDir = resolve(REPO_ROOT, '.github/workflows');
const workflows = readdirSync(workflowsDir)
  .filter((name) => name.endsWith('.yml'))
  .map((name) => readRepoFile(`.github/workflows/${name}`));

describe('every Cloudflare Worker in the repo has a workflow that deploys it', () => {
  it.each(workers.filter((name) => !(name in MANUAL)))('%s', (name) => {
    const deploys = workflows.some(
      (text) => text.includes(`infra/cloudflare/workers/${name}`) && /wrangler@[\d.]+ deploy/.test(text),
    );
    expect(deploys).toBe(true);
  });

  it('the manual list names only Workers that exist', () => {
    for (const name of Object.keys(MANUAL)) expect(workers).toContain(name);
  });
});
