// Run in a fresh process against a private source tree: fingerprint caches are
// process-local and must not be reset or bypassed by the regression.
import { computeTemplateIdentity, type ResolvedTemplate } from '../../templates';
import { maybeSwapAgent } from '../../runtime-images';
import type { SandboxProviderAdapter } from '../../providers';
import { buildCliConnectorSourceDigest } from '@kortix/shared/sandbox-runtime-artifact';
import { resolve } from 'node:path';

const project = { projectId: 'recipe-project', repoUrl: '', defaultBranch: 'dev', manifestPath: 'kortix.yaml' };
const template: ResolvedTemplate = {
  templateId: 'recipe-template', projectId: project.projectId, slug: 'app', name: 'app',
  isShared: false, source: 'toml', provider: 'fixture', image: 'ubuntu:24.04',
  dockerfilePath: null, entrypoint: null, cpu: 2, memoryGb: 4, diskGb: 20,
  containerRuntime: false, residentialProxy: null, providerState: 'active',
  providerSnapshotName: null, contentHash: null, builtFromCommit: null,
  swapKey: null, lastReady: {},
};
const identities = await Promise.all([
  computeTemplateIdentity(project, template, { imageRegion: async () => 'fixture-region' }),
  computeTemplateIdentity(project, { ...template, isShared: true, source: 'platform', slug: 'default', image: null }),
]);
const previous: Array<{ snapshotName: string; swapKey: string }> = process.argv[2]
  ? await Bun.file(process.argv[2]).json() : [];
let providerCalls = 0;
const forbidden = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };
const provider: SandboxProviderAdapter = {
  id: 'fixture', isConfigured: () => true,
  buildSnapshot: forbidden, deleteSnapshot: forbidden, listSnapshots: forbidden,
  getSnapshotState: async () => { providerCalls++; return 'active'; },
  swapAgent: async () => { providerCalls++; },
};
const swaps = await Promise.all(identities.map((identity, index) => {
  const predecessor = previous[index];
  return maybeSwapAgent({ ...template, swapKey: predecessor?.swapKey ?? null }, identity, provider, predecessor?.snapshotName ?? null);
}));
console.log(JSON.stringify({
  identities, swaps, providerCalls,
  connectorDigest: await buildCliConnectorSourceDigest(resolve(import.meta.dir, '../../../../../../apps/cli')),
}));
