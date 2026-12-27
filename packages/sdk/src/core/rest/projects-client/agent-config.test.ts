import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { configureKortix } from '../../http/config';
import {
  type AgentConfigBlock,
  getAgentConfig,
  grantSecretToAgent,
  updateAgentConfig,
} from './agent-config';

let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
let nextBody: Record<string, unknown> = { ok: true };

beforeEach(() => {
  calls = [];
  nextBody = { ok: true };
  globalThis.fetch = mock(async (url: unknown, options: RequestInit = {}) => {
    calls.push({
      url: String(url),
      body: options.body
        ? (JSON.parse(String(options.body)) as Record<string, unknown>)
        : {},
    });
    return new Response(JSON.stringify(nextBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({
  backendUrl: 'http://test.local',
  getToken: async () => 'token',
});

describe('AgentConfigBlock', () => {
  test('accepts an agent sandbox template slug', () => {
    const block: AgentConfigBlock = { sandbox: 'ml' };
    expect(block.sandbox).toBe('ml');
  });

  test('carries the path of the agent .md (server-owned `file`)', () => {
    const block: AgentConfigBlock = { file: 'agents/support.md' };
    expect(block.file).toBe('agents/support.md');
  });

  test('accepts the canonical required connector field', () => {
    const block: AgentConfigBlock = {
      connectors: ['gmail'],
      connectors_required: ['gmail'],
    };
    expect(block.connectors_required).toEqual(['gmail']);
  });

  test('accepts a space slug (and empty string to clear)', () => {
    const grouped: AgentConfigBlock = { space: 'engineering' };
    const cleared: AgentConfigBlock = { space: '' };
    expect(grouped.space).toBe('engineering');
    expect(cleared.space).toBe('');
  });
});

describe('updateAgentConfig', () => {
  test('serializes the deprecated input alias as canonical', async () => {
    await updateAgentConfig('project-1', 'support', {
      connectors: ['gmail'],
      connectors_personal: ['gmail', 'gmail'],
    });
    expect(calls[0]?.body).toMatchObject({
      connectors: ['gmail'],
      connectors_required: ['gmail'],
    });
    expect(calls[0]?.body).not.toHaveProperty('connectors_personal');
  });

  test('sends the agent space through to the PUT body', async () => {
    await updateAgentConfig('project-1', 'support', { skills: 'all', space: 'engineering' });
    expect(calls[0]?.body).toMatchObject({ space: 'engineering' });
  });

  test('a GET -> PUT round trip sends the block `file` back unchanged', async () => {
    nextBody = { agent: 'support', schema_version: 2, editable: true, block: { file: 'agents/support.md', skills: 'all' } };
    const current = await getAgentConfig('project-1', 'support');
    nextBody = { ok: true, agent: 'support', schema_version: 2, block: current.block };
    await updateAgentConfig('project-1', 'support', current.block ?? {});
    expect(calls[1]?.body).toMatchObject({ file: 'agents/support.md', skills: 'all' });
  });

  test('accepts matching normalized aliases', async () => {
    await updateAgentConfig('project-1', 'support', {
      connectors: ['gmail', 'slack'],
      connectors_required: ['gmail', 'slack'],
      connectors_personal: ['slack', 'gmail'],
    });
    expect(calls[0]?.body.connectors_required).toEqual(['gmail', 'slack']);
    expect(calls[0]?.body).not.toHaveProperty('connectors_personal');
  });

  test('rejects conflicting aliases before sending a request', async () => {
    await expect(
      updateAgentConfig('project-1', 'support', {
        connectors: ['gmail', 'slack'],
        connectors_required: ['gmail'],
        connectors_personal: ['slack'],
      }),
    ).rejects.toThrow('connectors_personal must match connectors_required');
    expect(calls).toHaveLength(0);
  });

  test('a refused save rejects, and reaches the host onError unless the caller shows it', async () => {
    const onError = mock(() => {});
    configureKortix({
      backendUrl: 'http://test.local',
      getToken: async () => 'token',
      onError,
      fetch: async () => Response.json({ error: 'refused' }, { status: 403 }),
    });
    try {
      await expect(updateAgentConfig('project-1', 'support', {}, { showErrors: false })).rejects.toThrow('refused');
      expect(onError).not.toHaveBeenCalled();
      await expect(updateAgentConfig('project-1', 'support', {})).rejects.toThrow('refused');
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });
    }
  });

  test('normalizes a deprecated response alias to canonical', async () => {
    nextBody = {
      ok: true,
      agent: 'support',
      schema_version: 2,
      block: {
        connectors: ['gmail'],
        connectors_personal: ['gmail'],
      },
    };
    const response = await updateAgentConfig('project-1', 'support', {
      connectors: ['gmail'],
    });
    expect(response.block?.connectors_required).toEqual(['gmail']);
    expect(response.block).not.toHaveProperty('connectors_personal');
  });
});

describe('grantSecretToAgent', () => {
  test('posts the agent to the secret grant route', async () => {
    nextBody = {
      identifier: 'BOUNDARY_TEST',
      agent: 'support',
      already_granted: false,
      adopted_governance: true,
    };
    const response = await grantSecretToAgent('project-1', 'BOUNDARY_TEST', 'support');
    expect(calls[0]?.url).toBe(
      'http://test.local/workspaces/project-1/secrets/BOUNDARY_TEST/grant',
    );
    expect(calls[0]?.body).toEqual({ agent: 'support' });
    expect(response.already_granted).toBe(false);
    expect(response.adopted_governance).toBe(true);
  });

  test('escapes an identifier that carries URL-significant characters', async () => {
    nextBody = {
      identifier: 'GMAPS/primary key',
      agent: 'support',
      already_granted: true,
      adopted_governance: false,
    };
    await grantSecretToAgent('project-1', 'GMAPS/primary key', 'support');
    expect(calls[0]?.url).toBe(
      'http://test.local/workspaces/project-1/secrets/GMAPS%2Fprimary%20key/grant',
    );
  });
});

describe('getAgentConfig', () => {
  // The agent page owns every state of this read (not found, the writer's
  // error page), so a failure must not also reach the host's global error
  // toast: a mistyped agent URL showed the empty state and a red toast.
  test('a 404 reaches the caller, not the global onError', async () => {
    const errors: unknown[] = [];
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token', onError: (e) => errors.push(e) });
    globalThis.fetch = mock(async () =>
      new Response(JSON.stringify({ error: 'No agent "kortx" declared in kortix.yaml' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
    try {
      await expect(getAgentConfig('project-1', 'kortx')).rejects.toThrow();
      expect(errors).toHaveLength(0);
    } finally {
      configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });
    }
  });

  test('normalizes a deprecated response alias to canonical', async () => {
    nextBody = {
      agent: 'support',
      schema_version: 2,
      editable: true,
      default_agent: 'support',
      block: {
        connectors: ['gmail'],
        connectors_personal: ['gmail'],
      },
    };
    const response = await getAgentConfig('project-1', 'support');
    expect(response.block?.connectors_required).toEqual(['gmail']);
    expect(response.block).not.toHaveProperty('connectors_personal');
  });
});


describe('repository access is obsolete', () => {
  test('a read drops repository_access and workspace, whichever API answered', async () => {
    for (const block of [{ workspace: 'runtime' }, { workspace: 'read' }, { repository_access: true }, { repository_access: false, workspace: 'branch' }]) {
      nextBody = { agent: 'support', schema_version: 2, block: { ...block, connectors: 'all' } };
      const response = await getAgentConfig('project-1', 'support');
      expect(response.block).toEqual({ connectors: 'all' });
    }
  });

  test('a write sends neither key and never throws on an old shape', async () => {
    for (const block of [{ workspace: 'runtime' }, { workspace: 'read' }, { repository_access: true, workspace: 'runtime' }, { repository_access: false }]) {
      calls = [];
      await updateAgentConfig('project-1', 'support', { ...block, connectors: 'all' } as AgentConfigBlock);
      expect(calls[0]?.body).toEqual({ connectors: 'all' });
    }
  });
});

describe('the current workspace map', () => {
  const workspace = { sandbox: 'node', repos: [{ path: '/workspace', sparse: ['apps/web'] }], setup: ['pnpm install'] };
  test('a read keeps it', async () => {
    nextBody = { agent: 'dev', schema_version: 3, block: { workspace, connectors: 'all' } };
    const response = await getAgentConfig('project-1', 'dev');
    expect(response.block).toEqual({ workspace, connectors: 'all' });
  });
  test('a write sends it; the legacy shapes still do not travel', async () => {
    await updateAgentConfig('project-1', 'dev', { workspace, connectors: 'all' });
    expect(calls[0]?.body).toEqual({ workspace, connectors: 'all' });
    calls = [];
    await updateAgentConfig('project-1', 'dev', { workspace: { project_repository: true } as never, connectors: 'all' });
    expect(calls[0]?.body).toEqual({ connectors: 'all' });
  });
});

// AD93: `permission` is the old name of `tool_permissions` (same value).
describe('tool_permissions', () => {
  const RULES = { bash: { 'git push *': 'ask', '*': 'allow' }, webfetch: 'deny' } as const;
  const OTHER = { bash: 'deny' } as const;

  test('a read from an API that answers only the old name carries both names', async () => {
    nextBody = { agent: 'support', block: { behavior: { permission: RULES } } };
    const { block } = await getAgentConfig('p1', 'support');
    expect(block?.behavior?.tool_permissions).toEqual(RULES);
    expect(block?.behavior?.permission).toEqual(RULES);
  });

  test('a read from an API that answers only the new name carries both names', async () => {
    nextBody = { agent: 'support', block: { behavior: { tool_permissions: RULES } } };
    const { block } = await getAgentConfig('p1', 'support');
    expect(block?.behavior?.tool_permissions).toEqual(RULES);
    expect(block?.behavior?.permission).toEqual(RULES);
  });

  test('a write of both names with the same rules sends only `tool_permissions`', async () => {
    await updateAgentConfig('p1', 'support', { behavior: { tool_permissions: RULES, permission: RULES } });
    const behavior = calls[0]!.body.behavior as Record<string, unknown>;
    expect(behavior.tool_permissions).toEqual(RULES);
    expect(behavior).not.toHaveProperty('permission');
  });

  test('a write of the old name alone sends it as written: every API version reads it', async () => {
    // An API built before the rename refuses `tool_permissions` (a strict schema); the current
    // API reads `permission` and saves `tool_permissions` in the file.
    await updateAgentConfig('p1', 'support', { behavior: { permission: RULES } });
    const behavior = calls[0]!.body.behavior as Record<string, unknown>;
    expect(behavior.permission).toEqual(RULES);
    expect(behavior).not.toHaveProperty('tool_permissions');
  });

  test('a write of both names with different rules sends both: the API keeps the one that changed', async () => {
    await updateAgentConfig('p1', 'support', { behavior: { tool_permissions: OTHER, permission: RULES } });
    const behavior = calls[0]!.body.behavior as Record<string, unknown>;
    expect(behavior.tool_permissions).toEqual(OTHER);
    expect(behavior.permission).toEqual(RULES);
  });
});
