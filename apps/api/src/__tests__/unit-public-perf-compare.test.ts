/** The verdict of the public load gate (`scripts/perf/compare.mjs`): it passes noise and fails a lost cache. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../scripts/perf/compare.mjs');
const ROUTES = ['spec', 'docs', 'live', 'v1live'];
type Sample = [p50: number, p95: number, p99: number];
let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'public-perf-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** One revision's result directory: two rounds of every workload with the given times. */
function results(name: string, rounds: [Sample, Sample], body = 'same'): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'contract.json'), JSON.stringify({ '/v1/openapi.json anonymous': { body: 'spec', headers: {} }, '/v1/health': { body } }));
  rounds.forEach(([med, p95, p99], round) => {
    const sample = { count: 10_000, med, 'p(95)': p95, 'p(99)': p99 };
    const metrics = {
      http_req_failed: { value: 0 },
      checks: { value: 1 },
      dropped_iterations: { count: 0 },
      http_req_duration: sample,
      ...Object.fromEntries(ROUTES.map((route) => [`http_req_duration{scenario:${route}}`, sample])),
    };
    for (const workload of [...ROUTES, 'mixed']) writeFileSync(join(dir, `${round + 1}-${workload}.json`), JSON.stringify({ metrics }));
  });
  return dir;
}
const compare = (before: string, after: string) => {
  const run = Bun.spawnSync(['node', SCRIPT, before, after]);
  return { code: run.exitCode, output: run.stdout.toString() };
};

describe('the public load gate', () => {
  test('passes identical code whose p99 moved past the spread of its own rounds', () => {
    // Measured: dev compared with itself.
    const run = compare(results('dev-1', [[0.84, 5.58, 12.3], [0.86, 3.27, 11.57]]), results('dev-2', [[0.82, 5.52, 15.64], [0.89, 4.12, 15.09]]));
    expect(run.output).not.toContain('REGRESSION');
    expect(run.code).toBe(0);
  });

  test('fails when both rounds take more than twice the slower base median', () => {
    const base = results('base', [[0.8, 2, 14], [0.9, 2, 15]]);
    expect(compare(base, results('lost-cache', [[5, 9, 15], [4.8, 9, 14]])).code).toBe(1);
    expect(compare(base, results('one-slow-round', [[5, 9, 15], [0.9, 2, 14]])).code).toBe(0);
  });

  test('fails when an answer changed', () => {
    expect(compare(results('answer-a', [[1, 2, 3], [1, 2, 3]]), results('answer-b', [[1, 2, 3], [1, 2, 3]], 'other')).code).not.toBe(0);
  });
});
