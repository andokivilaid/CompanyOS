import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

function setTestEnv(name: string, value: string): void {
  if (!process.env[name] || process.env[name]?.startsWith('encrypted:')) process.env[name] = value;
}
setTestEnv('DATABASE_URL', 'postgres://postgres:postgres@127.0.0.1:54322/postgres');
setTestEnv('SUPABASE_URL', 'http://127.0.0.1:54321');
setTestEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role');
setTestEnv('API_KEY_SECRET', 'test-api-key-secret');
setTestEnv('TUNNEL_SIGNING_SECRET', 'test-tunnel-signing-secret');
setTestEnv('ALLOWED_SANDBOX_PROVIDERS', 'platinum');
setTestEnv('KORTIX_URL', 'https://api.example.com');
setTestEnv('FRONTEND_URL', 'http://localhost:3000');
setTestEnv('INTERNAL_KORTIX_ENV', 'dev');
setTestEnv('RECALL_BASE_URL', 'https://us-west-2.recall.ai/api/v1');
setTestEnv('PLATINUM_API_URL', 'https://api.platinum.dev');
setTestEnv('PLATINUM_API_KEY', 'pt_test_key');

const { resolveSessionSandboxRegion, workspaceRegionChoice, offeredWorkspaceRegions } = await import('./sandbox-region');
const { platinumUsRegion } = await import('../../shared/platinum-region');
const { buildFeatureFlagCatalog } = await import('../../feature-flags/registry');
const { config } = await import('../../config');

const US = { region: 'us' };
const EU = { region: 'eu' };
/** Stored by the retired `us_region` feature flag; still read. */
const LEGACY_ON = { experimental: { us_region: true } };
const LEGACY_OFF = { experimental: { us_region: false } };
const regionEnv = ['KORTIX_PLATINUM_US_REGION', 'AWS_REGION', 'DATABASE_URL', 'KORTIX_PROJECT_SNAPSHOT_S3_REGION', 'KORTIX_CONFIG_ARCHIVE_S3_REGION'] as const;
let saved: Record<string, string | undefined>;
let savedDefault: boolean;

beforeEach(() => {
  saved = Object.fromEntries(regionEnv.map((key) => [key, process.env[key]]));
  savedDefault = config.KORTIX_PLATINUM_US_REGION_DEFAULT;
});
afterEach(() => {
  for (const key of regionEnv) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  (config as { KORTIX_PLATINUM_US_REGION_DEFAULT: boolean }).KORTIX_PLATINUM_US_REGION_DEFAULT = savedDefault;
});

function setUsDefault(on: boolean): void {
  (config as { KORTIX_PLATINUM_US_REGION_DEFAULT: boolean }).KORTIX_PLATINUM_US_REGION_DEFAULT = on;
}

describe('workspace region', () => {
  test('us chooses the configured US placement independently of API, database and archive regions', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    process.env.AWS_REGION = 'us-west-2';
    process.env.DATABASE_URL = 'postgres://u:p@db.cluster-test.us-west-2.rds.amazonaws.com/db';
    process.env.KORTIX_PROJECT_SNAPSHOT_S3_REGION = 'us-west-2';
    process.env.KORTIX_CONFIG_ARCHIVE_S3_REGION = 'us-west-2';
    expect(resolveSessionSandboxRegion(US)).toBe('us-east');
    for (const key of ['AWS_REGION', 'DATABASE_URL', 'KORTIX_PROJECT_SNAPSHOT_S3_REGION', 'KORTIX_CONFIG_ARCHIVE_S3_REGION']) {
      delete process.env[key];
      expect(resolveSessionSandboxRegion(US)).toBe('us-east');
    }
  });

  test('eu, or never chosen with the default off ⇒ the home region (undefined)', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    setUsDefault(false);
    expect(resolveSessionSandboxRegion(EU)).toBeUndefined();
    expect(resolveSessionSandboxRegion({})).toBeUndefined();
    expect(resolveSessionSandboxRegion(null)).toBeUndefined();
    expect(workspaceRegionChoice({})).toBe('eu');
  });

  test('a value stored by the retired us_region flag still places the workspace; the region key wins over it', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    setUsDefault(false);
    expect(workspaceRegionChoice(LEGACY_ON)).toBe('us');
    expect(resolveSessionSandboxRegion(LEGACY_ON)).toBe('us-east');
    setUsDefault(true);
    expect(workspaceRegionChoice(LEGACY_OFF)).toBe('eu');
    expect(workspaceRegionChoice({ ...LEGACY_ON, region: 'eu' })).toBe('eu');
    expect(workspaceRegionChoice({ ...LEGACY_OFF, region: 'us' })).toBe('us');
  });

  test('the deployment default (KORTIX_PLATINUM_US_REGION_DEFAULT) decides for a workspace that never chose', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    setUsDefault(true);
    expect(workspaceRegionChoice({})).toBe('us');
    expect(workspaceRegionChoice(EU)).toBe('eu');
  });

  test('an unknown stored value falls through to the next source', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    setUsDefault(false);
    expect(workspaceRegionChoice({ region: 'mars' })).toBe('eu');
    expect(workspaceRegionChoice({ region: 'mars', experimental: { us_region: true } })).toBe('us');
  });

  test('environment unset ⇒ only Europe is offered, and a workspace that chose us still gets the home region', () => {
    delete process.env.KORTIX_PLATINUM_US_REGION;
    setUsDefault(true);
    expect(offeredWorkspaceRegions().map((r) => r.id)).toEqual(['eu']);
    expect(workspaceRegionChoice(US)).toBe('eu');
    expect(resolveSessionSandboxRegion(US)).toBeUndefined();
    expect(resolveSessionSandboxRegion(LEGACY_ON)).toBeUndefined();
  });

  test('environment set ⇒ Europe and the United States are offered, Europe first', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    expect(offeredWorkspaceRegions()).toEqual([
      { id: 'eu', name: 'Europe' },
      { id: 'us', name: 'United States' },
    ]);
  });

  test('the us_region flag ("US sandboxes") is listed and available only where a US region is configured', () => {
    process.env.KORTIX_PLATINUM_US_REGION = 'us-east';
    const listed = buildFeatureFlagCatalog({}).find((f: { key: string }) => f.key === 'us_region');
    expect([listed?.name, listed?.available]).toEqual(['US sandboxes', true]);
    delete process.env.KORTIX_PLATINUM_US_REGION;
    expect(buildFeatureFlagCatalog({}).find((f: { key: string }) => f.key === 'us_region')?.available ?? false).toBe(false);
  });

  test('a malformed region value is ignored rather than sent to Platinum', () => {
    for (const bad of ['US-EAST', 'us east', 'us-east; rm -rf', 'x', ' ']) {
      process.env.KORTIX_PLATINUM_US_REGION = bad;
      expect(platinumUsRegion()).toBeNull();
      expect(resolveSessionSandboxRegion(US)).toBeUndefined();
    }
    process.env.KORTIX_PLATINUM_US_REGION = '  us-east  ';
    expect(platinumUsRegion()).toBe('us-east');
  });
});
