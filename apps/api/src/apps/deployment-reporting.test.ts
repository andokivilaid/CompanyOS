import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { auditDeploymentOutcome } from './deployment-audit';

// Evaluate the actual private orchestration functions with local collaborators,
// without importing the worker's provider graph or changing global module mocks.
const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./deployment-worker.ts', import.meta.url), 'utf8'),
);
const functions = ['driveStaticDeployment', 'rollOutDeployment', 'recordDeploymentFailure',
  'reportDeploymentActivation', 'retireDeploymentHistory'].flatMap((name) => {
  const match = source.match(new RegExp(`^async function ${name}\\([\\s\\S]*?^}`, 'm'));
  return match ? [match[0]] : [];
}).join('\n');

function fixture(options: { previous?: string | null; eventError?: boolean; cleanupError?: boolean; retentionError?: boolean; auditError?: boolean; instancesError?: boolean } = {}) {
  const calls: unknown[][] = [];
  const app = { appId: 'app', accountId: 'account', projectId: 'project', slug: 'slug' };
  const claimed = { deploymentId: 'new', appId: 'app', attemptCount: 3 };
  const auditRef = { ...app, deploymentId: 'new', createdBy: 'member' };
  const fail = new Error('injected');
  const deps = {
    setDeploymentStatus: async () => {}, prepareDeploymentSource: async () => ({ sourceDir: 'source' }),
    resolveDeploymentBuild: async () => ({ rawBuildSpec: {}, source: {}, normalized: { buildSpec: {} }, runtimeEnvironment: { env: {} } }),
    publishStaticSite: async () => ({ files: 1, uploadedBlobs: 1, reusedBlobs: 0, iconPath: 'icon.png' }),
    db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [app] }) }) }),
      update: () => ({ set: () => ({ where: async () => { calls.push(['failure-update']); } }) }) },
    apps: {}, appDeployments: {}, and: () => {}, eq: () => {}, isNull: () => {},
    activateDeployment: async () => options.previous === undefined ? 'old' : options.previous,
    event: async (id: string, type: string, message: string, input: unknown) => {
      if (type !== 'deployment_activated' && type !== 'deployment_failed') return;
      calls.push(['event', id, type, message, input]);
      if (options.eventError) throw fail;
    },
    auditDeploymentOutcome: async (...args: Parameters<typeof auditDeploymentOutcome>) => {
      calls.push(['audit', args[0], args[1]]);
      await auditDeploymentOutcome(args[0], args[1], async () => { if (options.auditError) throw fail; });
    },
    refreshServedConnectors: (value: unknown) => { calls.push(['connector', value]); },
    releaseInstances: async (id: string) => { calls.push(['instances', id]); if (options.instancesError) throw fail; return ['machine']; },
    teardownAppRuntimes: async (instances: unknown) => { calls.push(['teardown', instances]); if (options.cleanupError) throw fail; },
    reconcileAppMachines: async (id: string, input: unknown) => { calls.push(['reconcile', id, input]); if (options.cleanupError) throw fail; },
    retireSupersededDeployments: async (id: string) => { calls.push(['retention', id]); if (options.retentionError) throw fail; },
    logger: { error: (...args: unknown[]) => { calls.push(['log', ...args]); } },
    releaseConfigOf: () => ({ deploy: { strategy: 'rolling' } }), releaseEnvironment: async () => ({}),
    rollOutRelease: async ({ activate }: { activate: () => Promise<void> }) => { await activate(); return { previousDeploymentId: 'corrected' }; },
    abandonRelease: async () => { calls.push(['abandon']); },
    appDeploymentFailureDisposition: () => ({ permanent: true, code: 'build_failed' }),
    diagnosisOf: () => null, PermanentAppDeploymentError: class extends Error {}, MAX_ATTEMPTS: 3,
  };
  const run = new Function(...Object.keys(deps), `${functions}\nreturn { driveStaticDeployment, rollOutDeployment, recordDeploymentFailure };`)(...Object.values(deps));
  const input = { claimed, owner: 'owner', hosting: {}, app, context: { app }, auditRef, state: { auditRef }, error: new Error('build failed') };
  return { calls, run, input, fail, auditRef, app };
}

for (const path of ['static', 'runtime'] as const) {
  const invoke = (f: ReturnType<typeof fixture>) => path === 'static' ? f.run.driveStaticDeployment(f.input) : f.run.rollOutDeployment(f.input);
  test(`${path}: exact activation payload and ordered reporting, cleanup, retention`, async () => {
    const f = fixture();
    await invoke(f);
    expect(f.calls).toEqual([
      ['event', 'new', 'deployment_activated', 'Deployment is serving traffic', { data: { previousDeploymentId: 'old', ...(path === 'static' ? { hosting: 'static' } : { strategy: 'rolling' }) } }],
      ['audit', f.auditRef, { outcome: 'activated', previousDeploymentId: 'old' }], ['connector', f.app],
      ...(path === 'static' ? [['instances', 'old'], ['teardown', ['machine']]] : [['reconcile', 'app', { hosting: {} }]]),
      ['retention', 'app'],
    ]);
  });
  test(`${path}: activation event errors propagate before audit and cleanup`, async () => {
    const f = fixture({ eventError: true });
    await expect(invoke(f)).rejects.toBe(f.fail);
    expect(f.calls.map(c => c[0])).toEqual(['event']);
  });
  test(`${path}: audit, cleanup and retention failures remain best effort`, async () => {
    const f = fixture({ auditError: true, cleanupError: true, retentionError: true });
    await invoke(f);
    expect(f.calls.map(c => c[0])).toEqual(['event', 'audit', 'connector', ...(path === 'static' ? ['instances', 'teardown'] : ['reconcile']), 'log', 'retention', 'log']);
    expect(f.calls.at(-1)).toEqual(['log', '[apps] deployment retention failed', { appId: 'app', error: 'injected' }]);
  });
}

test('runtime: an activation returning itself uses the rollout previous deployment', async () => {
  const f = fixture({ previous: 'new' });
  await f.run.rollOutDeployment(f.input);
  expect(f.calls[0]?.[4]).toEqual({ data: { previousDeploymentId: 'corrected', strategy: 'rolling' } });
  expect(f.calls[1]?.[2]).toEqual({ outcome: 'activated', previousDeploymentId: 'corrected' });
});
test('static: no previous deployment skips machine cleanup', async () => {
  const f = fixture({ previous: null });
  await f.run.driveStaticDeployment(f.input);
  expect(f.calls.map(c => c[0])).toEqual(['event', 'audit', 'connector', 'retention']);
  expect(f.calls[1]?.[2]).toEqual({ outcome: 'activated', previousDeploymentId: null });
});
test('terminal failure audits after cleanup, update and best-effort failure event', async () => {
  const f = fixture({ eventError: true });
  await f.run.recordDeploymentFailure(f.input);
  expect(f.calls.map(c => c[0])).toEqual(['abandon', 'failure-update', 'event', 'log', 'audit']);
  expect(f.calls.at(-1)).toEqual(['audit', f.auditRef, { outcome: 'failed', errorCode: 'build_failed', attempt: 3 }]);
});

test('static: failure to load previous instances still propagates before retention', async () => {
  const f = fixture({ instancesError: true });
  await expect(f.run.driveStaticDeployment(f.input)).rejects.toBe(f.fail);
  expect(f.calls.map(c => c[0])).toEqual(['event', 'audit', 'connector', 'instances']);
});
