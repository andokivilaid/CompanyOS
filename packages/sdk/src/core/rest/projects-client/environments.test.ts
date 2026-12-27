import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { configureKortix } from '../../http/config';
import { listWorkspaceEnvironments, type WorkspaceEnvironments } from './environments';

let calls: string[] = [];
const body: WorkspaceEnvironments = {
  default_environment: 'research',
  environments: [
    {
      name: 'research',
      display_name: 'Research',
      builds_image: true,
      network: { mode: 'allow', allow: ['pypi.org'], deny: null, residential_proxy: false },
      repos: 1,
      setup: 2,
    },
  ],
};

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });

describe('listWorkspaceEnvironments', () => {
  test('reads the declared environments of a workspace', async () => {
    const result = await listWorkspaceEnvironments('11111111-1111-4111-8111-111111111111');
    expect(calls).toEqual(['http://test.local/workspaces/11111111-1111-4111-8111-111111111111/environments']);
    expect(result).toEqual(body);
  });
});
