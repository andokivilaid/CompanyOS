import type { AgentConfigResponse } from '@kortix/sdk';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentConfigCanWrite, agentConfigQueryKey, agentConfigSaveOptions, applyAgentConfigSaveResponse } from './use-agent-config';

describe('agentConfigCanWrite', () => {
  test('a level on the agent file (path_access on) decides, whatever project.agent.write says', () => {
    const access = { level: 'write' } as unknown as NonNullable<AgentConfigResponse['access']>;
    expect(agentConfigCanWrite({ access }, false)).toBe(true);
  });
  test('without a level, project.agent.write decides', () => {
    expect(agentConfigCanWrite({}, false)).toBe(false);
    expect(agentConfigCanWrite({}, true)).toBe(true);
    expect(agentConfigCanWrite(undefined, true)).toBe(true);
    expect(agentConfigCanWrite(undefined, false)).toBe(false);
  });
});

describe('applyAgentConfigSaveResponse', () => {
  test('replaces a stale all-secrets grant with the explicit saved list', () => {
    const queryClient = new QueryClient();
    const key = agentConfigQueryKey('project-1', 'kortix');
    const stale: AgentConfigResponse = {
      agent: 'kortix',
      schema_version: 3,
      editable: true,
      default_agent: 'kortix',
      block: { secrets: 'all' },
    };
    queryClient.setQueryData(key, stale);

    applyAgentConfigSaveResponse(queryClient, 'project-1', 'kortix', {
      ok: true,
      agent: 'kortix',
      schema_version: 3,
      block: { secrets: ['MAIL_TOKEN'] },
    });

    expect(queryClient.getQueryData<AgentConfigResponse>(key)).toEqual({
      ...stale,
      block: { secrets: ['MAIL_TOKEN'] },
    });
  });
});

describe('applyAgentConfigSaveResponse on an empty cache', () => {
  test('a saved block is editable: the save itself proves the server accepted the edit', () => {
    const queryClient = new QueryClient();
    applyAgentConfigSaveResponse(queryClient, 'project-1', 'kortix', {
      ok: true,
      agent: 'kortix',
      schema_version: 3,
      block: { skills: 'all', commands: ['weekly-report'] },
    });
    expect(
      queryClient.getQueryData<AgentConfigResponse>(agentConfigQueryKey('project-1', 'kortix'))?.editable,
    ).toBe(true);
  });
});

const hookSource = readFileSync(join(import.meta.dir, 'use-agent-config.ts'), 'utf8');

describe('agent-config save', () => {
  test('a save writes the cache and never refetches the agent-config read', () => {
    const onSuccess = hookSource.slice(hookSource.indexOf('onSuccess:'));
    expect(onSuccess).toContain('applyAgentConfigSaveResponse(');
    expect(onSuccess).not.toContain('agentConfigQueryKey(');
  });
});

describe('saves of one workspace', () => {
  test('two saves started together run one after the other, from any mounted editor', async () => {
    const client = new QueryClient();
    const log: string[] = [];
    // The scope `useUpdateAgentConfig` gives every save of a workspace.
    const save = (name: string) =>
      client.getMutationCache().build(client, {
        ...agentConfigSaveOptions('p1'),
        mutationFn: async () => {
          log.push(`${name} starts`);
          await Promise.resolve();
          log.push(`${name} ends`);
        },
      });
    await Promise.all([save('first').execute(undefined), save('second').execute(undefined)]);
    expect(log).toEqual(['first starts', 'first ends', 'second starts', 'second ends']);
  });
});
