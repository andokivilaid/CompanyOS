import { describe, expect, mock, test } from 'bun:test';

mock.module('../../config-releases/store', () => ({
  getConfigArchiveStore: () => ({ signedUrl: async () => 'https://archive.kortix.test/release.tar?sig=1' }),
}));
mock.module('../../git-proxy/project-snapshot-store', () => ({
  projectSnapshotProbeUrls: () => [
    Promise.resolve('https://snapshots.kortix.test/s.tar?sig=1'),
    Promise.resolve('https://volumes.kortix.test/s.tar?sig=2'),
  ],
}));
mock.module('../../llm-gateway/sandbox-base-url', () => ({
  resolveLlmGatewayBaseUrl: () => 'https://gateway.kortix.test/v1',
}));

const { resolveSessionNetwork, providerNetworkOption, recordedSessionNetwork } = await import('./session-network');

describe('resolveSessionNetwork', () => {
  test('omitted network is open internet: no policy', async () => {
    expect(await resolveSessionNetwork(null, 'platinum')).toBeUndefined();
    expect(await resolveSessionNetwork(undefined, 'platinum')).toBeUndefined();
    expect(await resolveSessionNetwork({ residential_proxy: true }, 'platinum')).toBeUndefined();
  });

  test('allow denies everything else and keeps every Kortix host the box calls', async () => {
    const option = await resolveSessionNetwork({ allow: ['pypi.org'] }, 'platinum');
    expect(option?.denyOut).toEqual(['0.0.0.0/0']);
    expect(option?.allowOut[0]).toBe('pypi.org');
    expect(option?.allowOut).toEqual(expect.arrayContaining(['gateway.kortix.test', 'snapshots.kortix.test', 'volumes.kortix.test', 'archive.kortix.test']));
  });

  test('deny keeps the internet open except the ranges', async () => {
    expect(await resolveSessionNetwork({ deny: ['10.0.0.0/8'] }, 'platinum')).toEqual({ allowOut: [], denyOut: ['10.0.0.0/8'] });
  });

  test('a restricted network on any provider other than Platinum (a removed one) never starts', async () => {
    await expect(resolveSessionNetwork({ allow: [] }, 'daytona')).rejects.toThrow('[network-policy]');
    await expect(resolveSessionNetwork({ deny: ['10.0.0.0/8'] }, 'daytona')).rejects.toThrow('[network-policy]');
  });

  test('an invalid network throws instead of booting open', async () => {
    await expect(resolveSessionNetwork({ allow: ['https://x.example.com'] }, 'platinum')).rejects.toThrow('invalid network');
  });
});

test('providerNetworkOption maps the compiled modes', () => {
  expect(providerNetworkOption({ mode: 'open' })).toBeUndefined();
  expect(providerNetworkOption({ mode: 'allow', allow: ['a.example.com'] })).toEqual({ allowOut: ['a.example.com'], denyOut: ['0.0.0.0/0'] });
});

// Postgres jsonb stores shorter keys first, so the recorded policy reads back as
// {denyOut, allowOut}. The no-op check compares JSON text: a reordered read made every
// base move re-apply an unchanged policy, and each apply resets the box's open connections.
test('recordedSessionNetwork reads a jsonb-reordered policy back equal to the desired one', () => {
  const desired = providerNetworkOption({ mode: 'allow', allow: ['a.example.com'] });
  const fromJsonb = { network_policy: { denyOut: ['0.0.0.0/0'], allowOut: ['a.example.com'] } };
  expect(JSON.stringify(recordedSessionNetwork(fromJsonb))).toBe(JSON.stringify(desired));
  expect(recordedSessionNetwork({ network_policy: null })).toBeNull();
  expect(recordedSessionNetwork({})).toBeUndefined();
});
