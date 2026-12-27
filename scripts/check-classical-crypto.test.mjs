import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const script = resolve(import.meta.dirname, 'check-classical-crypto.mjs');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crypto-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 'agent@example.test');
  mkdirSync(join(dir, 'apps'), { recursive: true });
  const write = (file, text) => writeFileSync(join(dir, file), text);
  write('apps/existing.ts', "const alg = 'ES256';\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const run = (baseRef = base, headRef = 'HEAD') =>
    spawnSync(process.execPath, [script, baseRef, headRef], { cwd: dir, encoding: 'utf8' });
  const commit = () => {
    git('add', '.');
    git('commit', '-qm', 'change');
  };
  return { write, commit, run, git };
}

test('real added signing and key generation lines fail with locations, never source values', (t) => {
  const f = fixture(t);
  f.write(
    'apps/new signing.ts',
    "const secret = 'DO_NOT_PRINT';\nconst alg = 'RS256';\ngenerateKeyPairSync('ed25519');\n",
  );
  f.commit();
  const r = f.run();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /apps\/new signing.ts":2: classical public-key crypto/);
  assert.match(r.stdout, /apps\/new signing.ts":3: classical public-key crypto/);
  assert.doesNotMatch(r.stdout + r.stderr, /DO_NOT_PRINT|RS256|generateKeyPairSync/);
});

test('deletion, untouched legacy, symmetric, hybrid and explicit compatibility exception pass', (t) => {
  const f = fixture(t);
  f.write('apps/existing.ts', '');
  f.write(
    'apps/allowed.ts',
    "const alg = 'HS256';\ngenerateKeyPairSync('ml-dsa-65');\nconst group = 'X25519MLKEM768';\nconst alg = 'ES256'; // crypto-compat: required partner wire protocol\n",
  );
  f.commit();
  assert.equal(f.run().status, 0);
});

test('unchanged legacy lines are not rescanned and uncommitted changes are not scanned', (t) => {
  const f = fixture(t);
  f.write('apps/existing.ts', "const alg = 'ES256';\nconst count = 1;\n");
  f.commit();
  f.write('apps/existing.ts', "const alg = 'RS256';\n");
  assert.equal(f.run().status, 0);
});

test('head is immutable, even when HEAD later moves', (t) => {
  const f = fixture(t);
  f.write('apps/ok.ts', 'const count = 1;\n');
  f.commit();
  const head = f.git('rev-parse', 'HEAD');
  f.write('apps/ok.ts', "generateKeyPair('rsa');\n");
  f.commit();
  assert.equal(f.run(undefined, head).status, 0);
  assert.equal(f.run().status, 1);
});

test('all supported literal patterns flag and empty exception cannot suppress them', (t) => {
  const f = fixture(t);
  f.write(
    'apps/patterns.ts',
    [
      "const alg = 'PS512';",
      "const alg = 'EdDSA';",
      "const alg = 'ES384';",
      "generateKeyPair('ec');",
      "generateKey('RS256');",
      "createSign('RSA-SHA256');",
      "const algorithm = 'ECDSA';",
      "const alg = 'RS256'; // crypto-compat:",
    ].join('\n'),
  );
  f.commit();
  const r = f.run();
  assert.equal(r.status, 1);
  assert.equal((r.stdout.match(/classical public-key crypto/g) || []).length, 8);
});

test('test and vendor files are excluded, invalid refs fail closed without leaking input', (t) => {
  const f = fixture(t);
  f.write('apps/example.test.ts', "const alg = 'RS256';\n");
  mkdirSync(join(f.git('rev-parse', '--show-toplevel'), 'apps/vendor'));
  f.write('apps/vendor/example.ts', "const alg = 'RS256';\n");
  f.commit();
  assert.equal(f.run().status, 0);
  const r = f.run('INVALID_PRIVATE_VALUE');
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout + r.stderr, /INVALID_PRIVATE_VALUE/);
});
