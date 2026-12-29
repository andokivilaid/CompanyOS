import { afterEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { AgentGrant } from '@kortix/db';
import { HTTPException } from 'hono/http-exception';
import { config } from '../config';
import { gateAgentOperation } from '../middleware/agent-operation-gate';
import { isAgentGrantDenial } from '../shared/dead-credential-log';
import { installOperationRegistry } from '../shared/operation-registry';

const original = config.KORTIX_AGENT_RULES;
afterEach(() => { config.KORTIX_AGENT_RULES = original; });

test('operation-gate permission refusals use the existing bounded denial logging without changing the response', async () => {
  config.KORTIX_AGENT_RULES = false;
  const app = new Hono<{ Variables: { agentGrant: AgentGrant } }>();
  let handled = false;
  let marked = false;
  app.use('*', async (c, next) => {
    c.set('agentGrant', { agent: 'synthetic', permissions: [], connectors: [] });
    await gateAgentOperation(c);
    await next();
  });
  app.get('/v1/workspaces/:id/files/search', (c) => { handled = true; return c.json({}, 200); });
  installOperationRegistry({
    routes: app.routes,
    getOpenAPI31Document: () => ({ paths: {
      '/v1/workspaces/{id}/files/search': { get: {
        operationId: 'files.search', 'x-kortix-action': 'project.file.read', 'x-kortix-exposure': 'agent',
      } },
    } }),
  });
  app.onError((err) => {
    if (!(err instanceof HTTPException)) throw err;
    marked = isAgentGrantDenial(err);
    return err.getResponse();
  });
  for (let i = 0; i < 3; i += 1) {
    const response = await app.request('/v1/workspaces/synthetic/files/search');
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'agent_scope_insufficient', operation: 'files.search', action: 'project.file.read',
      source: 'agent_permissions',
      request_access: { resource_type: 'permission', resource_id: 'project.file.read', level: 'use' },
      ask: 'kortix access ask permission project.file.read --reason "<why>"',
    });
    expect(marked).toBe(true);
  }
  expect(handled).toBe(false);
});
