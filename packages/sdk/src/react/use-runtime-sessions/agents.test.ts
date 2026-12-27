import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import type { Agent } from '../../core/runtime/runtime-types';
import { qk } from '../query-keys';
import { useAllVisibleAgents, useVisibleAgents } from '../use-visible-agents';
import { projectConfigAgentsToRuntimeAgents } from './agents';
import { runtimeKeys } from './keys';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const config = (defaultAgent: string | null) =>
  ({
    default_agent: defaultAgent,
    agents: [
      { name: 'kortix', path: 'kortix.md', description: null, mode: 'primary' },
      {
        name: 'memory-reflector',
        path: 'memory-reflector.md',
        description: null,
        mode: 'primary',
      },
    ],
  }) as any;

describe('projectConfigAgentsToRuntimeAgents', () => {
  test('places the declared project default first for fallback consumers', () => {
    expect(
      projectConfigAgentsToRuntimeAgents(config('memory-reflector')).map((agent) => agent.name),
    ).toEqual(['memory-reflector', 'kortix']);
  });

  test('preserves manifest order when there is no declared default', () => {
    expect(projectConfigAgentsToRuntimeAgents(config(null)).map((agent) => agent.name)).toEqual([
      'kortix',
      'memory-reflector',
    ]);
  });
});

// Both published agent-picker hooks, mounted over a seeded query cache: the same
// filtered list for every option shape, each stable across a re-render.
describe('useVisibleAgents and useAllVisibleAgents (mounted)', () => {
  const agents = [
    { name: 'kortix', mode: 'primary' },
    { name: 'native-one', mode: 'primary', native: true },
    { name: 'switched-off', mode: 'primary', enabled: false },
    { name: 'reviewer', mode: 'subagent' },
  ] as Agent[];

  for (const [label, options, key] of [
    ['projectId', { projectId: 'p-agents' }, [...qk.project.detail('p-agents'), 'agents']],
    ['directory', { directory: '/work' }, [...runtimeKeys.agents(), 'dir', '/work']],
    ['no options', undefined, runtimeKeys.agents()],
  ] as const) {
    test(`${label}: both hooks list the selectable agents and keep one reference per hook`, () => {
      const client = new QueryClient();
      client.setQueryData(key, agents);
      const seen: Array<{ visible: Agent[]; all: Agent[] }> = [];
      function Pickers() {
        seen.push({ visible: useVisibleAgents(options), all: useAllVisibleAgents(options) });
        return null;
      }
      const tree = () => createElement(QueryClientProvider, { client }, createElement(Pickers));
      let renderer: ReturnType<typeof create> | undefined;
      act(() => {
        renderer = create(tree());
      });
      act(() => renderer?.update(tree()));
      const first = seen[0];
      const last = seen.at(-1);
      expect(first?.visible.map((agent) => agent.name)).toEqual(['kortix', 'reviewer']);
      expect(first?.all).toEqual(first?.visible ?? []);
      expect(last?.visible).toBe(first?.visible ?? []);
      expect(last?.all).toBe(first?.all ?? []);
      act(() => renderer?.unmount());
      client.clear();
    });
  }
});
