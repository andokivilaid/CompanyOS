import { expect, test } from 'bun:test';
import { ensureSessionImage, type EnsureSandboxImageResult } from './builder';

// Incident shape: a replacement is building, but the project's last boot
// points to a template that the provider no longer accepts. Recovery must not
// select that historical record a second time while the replacement builds.
test('a rejected historical boot is replaced by the in-flight image on recovery', async () => {
  const project = { projectId: 'synthetic-project', repoUrl: 'file:///nowhere', defaultBranch: 'main', manifestPath: 'kortix.yaml' };
  const image = (snapshotName: string): EnsureSandboxImageResult => ({
    snapshotName, slug: 'dev', contentHash: snapshotName, built: false,
    isDefault: false, spec: { cpu: 2, memoryGb: 4, diskGb: 20 },
  });
  let completeBuild: (value: EnsureSandboxImageResult) => void = () => {};
  const build = new Promise<EnsureSandboxImageResult>((resolve) => { completeBuild = resolve; });
  let historicalReads = 0;
  const options = {
    slug: 'dev',
    resolve: async (_project: typeof project, opts: { onStep?: (step: { state: 'building'; image: string }) => void } = {}) => {
      opts.onStep?.({ state: 'building', image: 'replacement' });
      return build;
    },
    lastBooted: async () => { historicalReads += 1; return image('removed-predecessor'); },
    // It may disappear between the readiness check and create.
    fallbackState: async () => 'active' as const,
  };
  const first = await ensureSessionImage(project, options);
  expect(first.snapshotName).toBe('removed-predecessor');
  // The provider refused this selection. The provisioning loop calls the
  // resolver again with verifyProvider, covered by session-sandbox.test.ts.
  const recovery = ensureSessionImage(project, { ...options, verifyProvider: true });
  completeBuild(image('replacement'));
  expect((await recovery).snapshotName).toBe('replacement');
  expect(historicalReads).toBe(1);
});
