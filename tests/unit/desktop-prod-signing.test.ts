import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWorkflow, REPO_ROOT as root } from '../src/fixtures/repo';

const workflow = readWorkflow('deploy-prod.yml');
const script = resolve(root, 'scripts/ci/prod-signing-config.js');

const jobBlock = (source: string, jobId: string): string => {
  const start = source.indexOf(`\n  ${jobId}:\n`);
  expect(start, `job ${jobId} is missing`).toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
};

// Only these variables reach the signing check; the test process env is not inherited.
const check = (platform: string, env: Record<string, string>) =>
  spawnSync(process.execPath, [script, platform], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  });

const MAC_CERT = { APPLE_CERTIFICATE: 'cert', APPLE_CERTIFICATE_PASSWORD: 'password' };
const MAC_API_KEY = {
  APPLE_API_KEY_P8: 'key-p8',
  APPLE_API_KEY_ID: 'key-id',
  APPLE_API_ISSUER: 'issuer-id',
};
const MAC_APPLE_ID = {
  APPLE_ID: 'notary@example.invalid',
  APPLE_APP_SPECIFIC_PASSWORD: 'app-password',
  APPLE_TEAM_ID: 'TEAMID1234',
};
const AZURE = {
  AZURE_SIGNING_TENANT_ID: 'tenant',
  AZURE_SIGNING_CLIENT_ID: 'client',
  AZURE_SIGNING_CLIENT_SECRET: 'secret',
  AZURE_SIGNING_ENDPOINT: 'endpoint',
  AZURE_SIGNING_ACCOUNT: 'account',
  AZURE_SIGNING_PROFILE: 'profile',
};

describe('production desktop signing configuration fails closed', () => {
  it('denies macOS when the certificate or notarization credentials are missing', () => {
    const noCert = check('macOS', MAC_API_KEY);
    expect(noCert.status).toBe(1);
    expect(noCert.stderr).toContain('APPLE_CERTIFICATE');

    const noNotary = check('macOS', MAC_CERT);
    expect(noNotary.status).toBe(1);
    expect(noNotary.stderr).toContain('notarization credentials');

    const partialApiKey = check('macOS', { ...MAC_CERT, APPLE_API_KEY_P8: 'key-p8' });
    expect(partialApiKey.status).toBe(1);
    expect(partialApiKey.stderr).toContain('notarization credentials');
  });

  it('allows macOS with a certificate and either notarization method', () => {
    for (const notary of [MAC_API_KEY, MAC_APPLE_ID]) {
      const result = check('macOS', { ...MAC_CERT, ...notary });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('signing configuration is complete');
    }
  });

  it('denies Windows without complete Azure or certificate credentials', () => {
    const empty = check('Windows', {});
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('AZURE_SIGNING_*');

    const partialAzure = check('Windows', { AZURE_SIGNING_PROFILE: 'profile' });
    expect(partialAzure.status).toBe(1);
  });

  it('allows Windows with complete Azure Artifact Signing or certificate credentials', () => {
    const azure = check('Windows', AZURE);
    expect(azure.status, azure.stderr).toBe(0);

    const certificate = check('Windows', {
      WINDOWS_CERTIFICATE: 'cert',
      WINDOWS_CERTIFICATE_PASSWORD: 'password',
    });
    expect(certificate.status, certificate.stderr).toBe(0);
  });

  it('allows Linux, whose AppImage carries no OS code-signing identity', () => {
    const result = check('Linux', {});
    expect(result.status, result.stderr).toBe(0);
  });
});

describe('deploy-prod desktop signing and attach gates', () => {
  const build = jobBlock(workflow, 'build-desktop');

  it('runs the fail-closed signing check before electron-builder', () => {
    expect(build).toContain('node scripts/ci/prod-signing-config.js "${{ runner.os }}"');
    expect(build.indexOf('prod-signing-config.js')).toBeLessThan(
      build.indexOf('exec electron-builder'),
    );
  });

  it('does not ignore a signing-credential read failure', () => {
    const readStep = build.slice(
      build.indexOf('Read signing credentials'),
      build.indexOf('Verify signing configuration'),
    );
    expect(readStep).not.toContain('continue-on-error');
  });

  it('has no conditional skip for signature verification or signing', () => {
    expect(build).not.toContain('steps.sign.outputs.enabled');
    expect(build).not.toContain('building UNSIGNED');
  });

  it('verifies macOS signature and notarization before uploading artifacts', () => {
    const start = build.indexOf('Verify the macOS installers are signed and notarized');
    expect(start).toBeGreaterThan(-1);
    expect(build.indexOf('Upload installer artifact')).toBeGreaterThan(start);
    const step = build.slice(start, build.indexOf('The Windows installer is signed'));
    expect(step).toContain("if: runner.os == 'macOS'");
    expect(step).toContain('codesign --verify --deep --strict');
    expect(step).toContain('spctl --assess --type execute');
    expect(step).toContain('xcrun stapler validate');
    expect(step).toContain('Developer ID Application');
  });

  it('verifies the Windows installer unconditionally before uploading artifacts', () => {
    const start = build.indexOf('The Windows installer is signed');
    expect(start).toBeGreaterThan(-1);
    expect(build.indexOf('Upload installer artifact')).toBeGreaterThan(start);
    const step = build.slice(start, build.indexOf('Upload installer artifact'));
    expect(step).toContain("if: runner.os == 'Windows'\n");
    expect(step).not.toContain('steps.sign');
    expect(step).toContain('Get-AuthenticodeSignature');
    expect(step).toContain("$sig.Status -ne 'Valid'");
    expect(step).toContain('Kortix AI Corp');
  });

  it('attaches installers only when every platform build succeeded', () => {
    const attach = jobBlock(workflow, 'attach-desktop');
    expect(attach).toContain(
      "needs.desktop-plan.outputs.build == 'false' || needs.build-desktop.result == 'success'",
    );
    expect(attach).toContain('::error::No desktop installers built');
    expect(attach).not.toContain('release ships CLI + images only');
  });
});
