/**
 * While a session's computer wakes, the chat shows its saved copy and no runtime
 * is bound yet (`SessionConnecting`). The saved log names every sub-agent, but
 * their messages are not loaded. Two sub-agent rows then read two empty threads
 * at once, and the screen must settle.
 *
 * Real: `ToolPartRenderer`, `TaskTool`, `useRuntimeThread`, the SDK and its store.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toolCallBlock, type ToolPart } from '@kortix/sdk';
import { useSessionStateStore } from '@kortix/sdk/react';
import { partError, partInput, partMetadata, partRawOutput, partStatus } from '@/lib/session/tool-part-accessors';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const none = () => null;

mock.module('react-native', () => ({ View: host('view') }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/projects/hooks', () => ({ useProjectSession: () => ({ data: undefined }) }));
mock.module('@/components/session/session-retry-display', () => ({ SessionRetryDisplay: none, useRetrySecondsLeft: () => 0 }));
mock.module('@/components/session/SessionErrorBanner', () => ({ TurnErrorDisplay: none }));
mock.module('./platform-card-body', () => ({ hasPlatformCardBody: () => false, PlatformCardBody: none }));
mock.module('./scheduling-pause-row', () => ({ SchedulingPauseRow: none }));
mock.module('../shared/message-row', () => ({ AgentRow: host('agent-row'), AgentRowBody: none, AgentFailure: none, OpenAgentAction: none }));
mock.module('../shared/infrastructure', () => ({
  ToolRunningContext: React.createContext(false),
  ToolOutcomeContext: React.createContext('ok'),
  StalePendingContext: React.createContext(false),
  ToolDurationContext: React.createContext<number | undefined>(undefined),
  TurnLiveContext: React.createContext(false),
  ToolMotionContext: React.createContext(true),
  BasicTool: none,
  RawOutputBlock: none,
  partError,
  partInput,
  partMetadata,
  partRawOutput,
  partStatus,
  useToolNavigation: () => ({ enabled: true, openSession: none }),
}));
mock.module('../shared/navigation', () => ({ ToolNavigationContext: React.createContext(true) }));
mock.module('../shared/surface', () => ({ useToolIndent: () => 0 }));
mock.module('../shared/styles', () => ({
  TURN_SPACE: { gap1_5: 6, gap2: 8 },
  TURN_TYPE: { xs: {}, sm: {} },
  useTurnPalette: () => ({ mutedForeground: 'gray' }),
}));
mock.module('../shared/tool-icons', () => ({ getToolIconByName: none }));
mock.module('../tool-error', () => ({ ToolError: none }));
mock.module('./register', () => ({}));

const { ToolPartRenderer } = await import('../tool-part-renderer');
await import('./task-tool');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  act(() => useSessionStateStore.getState().reset());
});

const head = (id: string, parent: string | null) => ({
  schema: 'kortix.session/2' as const,
  v: 1,
  thread_id: id,
  parent_thread_id: parent,
  spawned_by: null,
  agent: null,
  title: null,
  created_at: '2030-01-01T00:00:00.000Z',
});
const agentCall = (child: string) =>
  toolCallBlock({
    type: 'tool',
    id: `part-${child}`,
    callID: `call-${child}`,
    tool: 'task',
    state: { status: 'completed', input: { description: child, subagent_type: 'general' }, output: 'done', metadata: { sessionId: child } },
  } as unknown as ToolPart);

test('a saved copy with several sub-agents renders while no runtime is bound (KRTX-6089)', () => {
  const children = ['ses_child_a', 'ses_child_b', 'ses_child_c'];
  useSessionStateStore.getState().applySessionLogPage('kses_saved', {
    session: { session_id: 'kses_saved' },
    generation: 1,
    threads: [head('ses_root', null), ...children.map((id) => head(id, 'ses_root'))],
    thread_id: 'ses_root',
    messages: [],
    has_more: false,
  });
  act(() => {
    tree = create(
      <QueryClientProvider client={new QueryClient()}>
        {children.map((id) => (
          <ToolPartRenderer key={id} call={agentCall(id)} />
        ))}
      </QueryClientProvider>,
    );
  });
  expect(tree!.root.findAllByType('agent-row' as never).map((row) => row.props.subtitle)).toEqual(children);
});
