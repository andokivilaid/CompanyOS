import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// KRTX-3420: every resolved release of these packages includes its advisory fix.
// Lockfiles are the shipped dependency inventory, including transitive copies.
const FIXED = {
  // GHSA-85x2-q946-cp5h, GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w (address parsing misdelivery)
  nodemailer: '>=10.1.4',
  // GHSA-mrhx-c7xc-m3w5 (unbounded issue accumulation). zod 3 is affected too but has
  // no fixed 3.x release: a documented exception (.trivyignore, pnpm.auditConfig).
  zod: '<4 || >=4.6.6',
  // GHSA-v27q-xm59-5w47, GHSA-j9p8-jr9h-jf4f, GHSA-9qhm-wq3j-j774, GHSA-q5xr-2c22-5qfr
  'node-forge': '>=1.5.0',
  // GHSA-fchq-xxfc-3c5m (AWS Lambda adapter host header path confusion)
  hono: '>=4.13.26',
  // GHSA-27r3-jxmh-p828 (DoS on trailing bytes after a compressed body)
  'body-parser': '>=2.4.0',
  // GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr (scheme spoofing, host confusion)
  'fast-uri': '>=3.1.9',
  // GHSA-834v-8h66-3h79 (import alias host code execution; test-only)
  'happy-dom': '>=21.0.4',
  // GHSA-rj75-hqrm-r3gf (quadratic selector parsing)
  'postcss-selector-parser': '>=6.1.5',
  // GHSA-rwwr-mcmf-whxp (plist parser)
  plist: '>=5.0.1',
  // GHSA-5vw7-xqq4-x9hg, GHSA-q6pp-gp3x-fc7h, GHSA-qxp6-2fh7-hvwj, GHSA-4fq2-59rh-c7cw
  tar: '>=8.1.9',
  // GHSA-xmcr-vgrj-vxj8
  'ua-parser-js': '>=0.7.42 <0.8.0 || >=1.0.42',
  glob: '>=15.0.5',
  'js-yaml': '>=4.3.3',
  ws: '>=7.5.16 <8 || >=8.23.4',
};

function resolved(keys, name, prefix) {
  return keys
    .filter((key) => key.startsWith(`${prefix}${name}@`))
    .map((key) => key.slice(`${prefix}${name}@`.length).split('(')[0]);
}

test('the workspace lockfile resolves every advisory package at its fixed version', () => {
  const lock = Bun.YAML.parse(readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8'));
  const keys = Object.keys(lock.packages);
  for (const [name, range] of Object.entries(FIXED)) {
    const versions = resolved(keys, name, '/');
    expect(versions.length, name).toBeGreaterThan(0);
    for (const version of versions) expect(Bun.semver.satisfies(version, range), `${name}@${version}`).toBe(true);
  }
});

test('the independently installed daemon lockfile resolves its advisory packages at fixed versions', () => {
  const lock = Bun.JSONC.parse(readFileSync(new URL('../../apps/kortix-sandbox-agent-server/bun.lock', import.meta.url), 'utf8'));
  const ids = Object.values(lock.packages).map((entry) => entry[0]);
  for (const name of ['hono', 'node-forge', 'tar', 'js-yaml', 'ws']) {
    const versions = ids
      .filter((id) => id.startsWith(`${name}@`))
      .map((id) => id.slice(`${name}@`.length));
    expect(versions.length, name).toBeGreaterThan(0);
    for (const version of versions) {
      expect(Bun.semver.satisfies(version, FIXED[name]), `${name}@${version}`).toBe(true);
    }
  }
});

// The scanner workspace (.deepsec) has its own lockfile. Its copies must be
// fixed releases too.
test('the scanner workspace resolves advisory packages at fixed versions', () => {
  const scanner = Bun.YAML.parse(readFileSync(new URL('../../.deepsec/pnpm-lock.yaml', import.meta.url), 'utf8'));
  const keys = Object.keys(scanner.packages);
  for (const name of ['hono', 'zod', 'tar', 'glob', 'ws']) {
    const versions = resolved(keys, name, '');
    expect(versions.length, name).toBeGreaterThan(0);
    for (const version of versions) {
      expect(Bun.semver.satisfies(version, FIXED[name]), `${name}@${version}`).toBe(true);
    }
  }
});
