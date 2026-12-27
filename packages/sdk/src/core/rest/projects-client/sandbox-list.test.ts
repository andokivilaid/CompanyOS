import { afterEach, expect, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { listWorkspaceSandboxTemplates, listWorkspaceSandboxes } from './sandbox';

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

test('both sandbox list names preserve the HTTP route and response for distinct workspaces', async () => {
  const paths: string[] = [];
  server = Bun.serve({ port: 0, fetch(request) {
    paths.push(new URL(request.url).pathname);
    return Response.json({ templates: [], primary_template: null });
  } });
  configureKortix({ backendUrl: `${server.url}v1`, getToken: async () => 'synthetic-token' });
  for (const id of ['workspace-one', 'workspace-two']) {
    expect(await listWorkspaceSandboxTemplates(id)).toEqual(await listWorkspaceSandboxes(id));
  }
  expect(paths).toEqual([
    '/v1/workspaces/workspace-one/sandboxes', '/v1/workspaces/workspace-one/sandboxes',
    '/v1/workspaces/workspace-two/sandboxes', '/v1/workspaces/workspace-two/sandboxes',
  ]);
});
