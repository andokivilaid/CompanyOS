// `contract.mjs record <file>` writes one revision's responses; `check <file>`
// holds later responses of the same revision to them, also under load.
// compare.mjs then holds the candidate's file to the base's.
//
// Handlers here are public: the two fixture callers exercise credential-bearing
// privacy headers, NOT authentication. Never use a real credential or remote host.
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { gunzipSync, inflateSync } from 'node:zlib';

const [mode, file] = process.argv.slice(2);
assert.ok(['record', 'check'].includes(mode) && file, 'usage: contract.mjs record|check <file>');
const digest = value => createHash('sha256').update(value).digest('hex');
const paths = ['/v1/openapi.json', '/v1/docs', '/health/live', '/v1/health/live'];
const cases = {
  anonymous: {},
  first: { authorization: 'Bearer fixture-alice' },
  second: { authorization: 'Bearer fixture-bob' },
  bad: { 'if-none-match': 'malformed', 'accept-encoding': 'gzip;q=0, deflate;q=0' },
  gzip: { 'accept-encoding': 'gzip, deflate, br' },
  deflate: { 'accept-encoding': 'deflate' },
  cookie: { cookie: 'fixture=alice', 'accept-encoding': 'gzip' },
  wildcard: { 'if-none-match': '*', 'accept-encoding': 'gzip' },
};
function get(path, headers) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: 37419, path, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve([res.statusCode, res.headers, Buffer.concat(chunks)]));
    });
    req.on('error', reject).end();
  });
}
const snapshots = {};
for (const path of paths) {
  let reference;
  for (const [name, headers] of Object.entries(cases)) {
    const [status, response, wire] = await get(name === 'bad' ? path + '?version=%ZZ' : path, headers);
    assert.equal(status, path.endsWith('.json') && name === 'wildcard' ? 304 : 200);
    const encoding = response['content-encoding'];
    const body = encoding === 'gzip' ? gunzipSync(wire) : encoding === 'deflate' ? inflateSync(wire) : wire;
    if (status === 200) assert.equal(digest(body), reference ??= digest(body));
    if (headers.authorization || headers.cookie) assert.equal(response['cache-control'], 'private, no-store');
    for (const h of ['date', 'connection', 'keep-alive', 'x-request-id', 'traceparent', 'server-timing']) delete response[h];
    snapshots[`${path} ${name}`] = { status, headers: response, body: digest(body), wire: digest(wire) };
  }
}
if (mode === 'record') writeFileSync(file, JSON.stringify(snapshots, null, 2) + '\n', { flag: 'wx' });
else assert.deepEqual(snapshots, JSON.parse(readFileSync(file)));
console.log(`${mode === 'record' ? 'Recorded' : 'Matched'} ${Object.keys(snapshots).length} public response contracts`);
