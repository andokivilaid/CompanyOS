// Compare two independent fixed-rate rounds per revision, never averaged requests.
//
// The verdict reads the median. These answers take about 1 ms, and their p99 is
// the scheduler's: identical code compared with itself moved it by up to 4 ms,
// past the spread of its own rounds (5 false regressions in one comparison).
// The gate is for what these routes can lose: the kept document and its kept
// encodings. Building them again costs many times the median. p95 and p99 are
// printed for the reader.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [before, after] = process.argv.slice(2);
const single = ['spec', 'docs', 'live', 'v1live'];
let failed = false;

// The candidate answers what the base answers. The spec describes the API's own
// routes, so a change that adds one changes its bytes: only those may differ.
// contract.mjs already held every encoding of it to one body per revision.
const [expected, actual] = [before, after].map(dir => JSON.parse(readFileSync(join(dir, 'contract.json'))));
if (expected['/v1/openapi.json anonymous'].body !== actual['/v1/openapi.json anonymous'].body) {
  console.log('NOTE the OpenAPI document differs from the base: expected only when this change edits the API');
  for (const snapshots of [expected, actual]) for (const [name, item] of Object.entries(snapshots)) {
    if (!name.startsWith('/v1/openapi.json')) continue;
    delete item.body, delete item.wire, delete item.headers.etag, delete item.headers['content-length'];
  }
}
assert.deepEqual(actual, expected);
console.log(`Candidate matches ${Object.keys(expected).length} base response contracts`);

for (const workload of [...single, 'mixed']) {
  const runs = [before, after].map(dir => [1, 2].map(n => {
    const { metrics: m } = JSON.parse(readFileSync(join(dir, `${n}-${workload}.json`)));
    assert.equal(m.http_req_failed.value, 0);
    assert.equal(m.checks.value, 1);
    assert.equal(m.dropped_iterations.count, 0);
    return m;
  }));
  for (const route of workload === 'mixed' ? ['all', ...single] : [workload]) {
    const key = 'http_req_duration' + (route === 'all' ? '' : `{scenario:${route}}`);
    const [base, head] = runs.map(pair => pair.map(m => {
      const sample = m[key];
      assert.ok(sample.count >= (route === 'spec' ? 360 : route === 'all' ? 5760 : 1800), `${key}: incomplete load`);
      assert.ok(['med','p(95)','p(99)'].every(k => Number.isFinite(sample[k])));
      return sample;
    }));
    const report = samples => samples.map(s => [s.med, s['p(95)'], s['p(99)']].map(x => x.toFixed(2)).join('/')).join(' ');
    const [a, b, x, y] = [...base, ...head].map(s => s.med);
    // Both rounds must be worse than twice the slower base round.
    const regression = Math.min(x, y) > 2 * Math.max(a, b);
    console.log(`${workload}/${route} p50/p95/p99 ms: ${report(base)} -> ${report(head)} ${regression ? 'REGRESSION' : 'ok'}`);
    failed ||= regression;
  }
}
if (failed) process.exitCode = 1;
