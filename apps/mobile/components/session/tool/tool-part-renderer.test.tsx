/**
 * Dispatch characterization for `ToolPartRenderer` — renders the four live
 * paths the legacy-deletion spec (`code-spec:delete-mobile-legacy-expanded-content`)
 * must preserve:
 *
 * 1. a registered tool renders the registry's row — registry-first, before
 *    the legacy `getExpandedContent` switch ever runs;
 * 2. a completed unregistered tool with output renders the `RawOutputBlock`
 *    fallback (and whitespace-only output renders nothing);
 * 3. an error part renders the failed row with a `ToolError` body — the error
 *    branch wins even for a registered tool;
 * 4. a pending permission surfaces the inline prompt under the row.
 *
 * The module graph is stubbed the same way
 * `project-screen-characterization.test.tsx` stubs its graph: `View`/`Text`
 * render their children as hosts, the heavy shared render surfaces become
 * visible stand-ins, and the registered row is a marker component registered
 * under `bash` (registry parity with web is the conformance probe's job —
 * `tools/conformance.test.ts`). The pure contracts stay real: `@kortix/sdk`,
 * `shared/registry`, `shared/tool-part`, `lib/session/activity`,
 * `lib/session/disclosure-store`, `lib/session/user-message`,
 * `lib/session/diff-utils`, `stores/tab-store`. Mocks are file-scoped in
 * Bun 1.3; the graph here is only reachable from this file.
 */

import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';
import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, sessionLogTurnSegments, sessionLogTurns, toolCallBlock, type SessionLogBlock, type SessionLogMessage, type ToolCallBlock, type ToolPart } from '@kortix/sdk';

// ─── Stand-ins for the heavy shared render surface ───────────────────────────

type HostProps = React.PropsWithChildren<Record<string, unknown>>;

/** Host `view`/`text` so the tree stays walkable without react-native. */
const View = ({ children, ...props }: HostProps) => React.createElement('view', props, children);
const Text = ({ children }: HostProps) => React.createElement('text', null, children);

/**
 * `BasicTool`'s trigger is an object on the fallback/error branches and a row
 * element on the registered one. The stand-in prints object triggers as one
 * `title · subtitle · args` line, so a row asserts by its own text.
 */
const triggerText = (trigger: unknown): React.ReactNode => {
  if (React.isValidElement(trigger)) return trigger;
  const { title, subtitle, args } = (trigger ?? {}) as {
    title?: string;
    subtitle?: string;
    args?: string[];
  };
  const words = [title, subtitle, ...(args ?? [])].filter((word): word is string => Boolean(word));
  return <Text>{words.join(' · ')}</Text>;
};

/** Only the palette field the code under test reads; styles never reach the host stand-ins. */
const PALETTE = { mutedForeground: '#71717a' };

mock.module('react-native', () => ({ View }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('@/components/ui/text', () => ({ Text }));
mock.module('@/lib/session/session-store', () => ({
  usePendingPermissions: () => [],
}));
mock.module('./shared/infrastructure', () => ({
  ToolRunningContext: React.createContext(false),
  ToolOutcomeContext: React.createContext('ok'),
  StalePendingContext: React.createContext(false),
  ToolDurationContext: React.createContext<number | undefined>(undefined),
  TurnLiveContext: React.createContext(false),
  ToolMotionContext: React.createContext(true),
  BasicTool: ({ trigger, children }: { trigger?: unknown; children?: React.ReactNode }) => (
    <view>
      {triggerText(trigger)}
      {children}
    </view>
  ),
  RawOutputBlock: ({ output }: { output: string }) => <text>{`RAW·${output}`}</text>,
}));
/** The sign-in button prints its href so a test can assert the link it opens. */
const opened: string[] = [];
mock.module('@/lib/utils/open-link', () => ({ openExternalLink: (url: string) => void opened.push(url) }));
mock.module('@/components/ui/button', () => ({
  Button: ({ children, onPress }: { children?: React.ReactNode; onPress?: () => void }) => React.createElement('view', { onPress }, children),
}));
mock.module('./shared/styles', () => ({
  TURN_SPACE: { gap1_5: 6, gap2: 8 },
  TURN_TYPE: { xs: {} },
  useTurnPalette: () => PALETTE,
}));
mock.module('./shared/tool-icons', () => ({ getToolIconByName: () => null }));
mock.module('./tool-error', () => ({
  ToolError: ({ error }: { error: unknown }) => <text>{`ERROR·${String(error)}`}</text>,
}));
mock.module('./generic-tool', () => ({
  GenericExpandedContent: () => <text>LEGACY-GENERIC-BODY</text>,
}));
mock.module('./tools/register', () => ({}));
/** The paused-scheduling notice: a marker naming the project and the rows it was mounted for. */
mock.module('./tools/scheduling-pause-row', () => ({
  SchedulingPauseRow: ({ projectId, triggers }: { projectId: string; triggers: { id: string }[] }) => (
    <text>{`PAUSE-NOTICE:${projectId}:${triggers.map((trigger) => trigger.id).join(',')}`}</text>
  ),
}));

// The legacy bodies `ToolPartRenderer` still imports. Markers, so a dispatch
// regression that reaches the legacy switch shows up as a rendered marker.
// From phase 2 on nothing imports these; the mocks then just sit unused.
mock.module('./tools/bash-tool', () => ({
  ShellExpandedContent: () => <text>LEGACY-SHELL-BODY</text>,
}));
mock.module('./tools/edit-tool', () => ({
  WriteEditExpandedContent: () => <text>LEGACY-WRITE-BODY</text>,
}));
mock.module('./tools/todo-write-tool', () => ({
  TodosExpandedContent: () => <text>LEGACY-TODOS-BODY</text>,
}));
mock.module('./tools/read-tool', () => ({
  ReadExpandedContent: () => <text>LEGACY-READ-BODY</text>,
}));
mock.module('./tools/web-search-tool', () => ({
  WebSearchExpandedContent: () => <text>LEGACY-WEBSEARCH-BODY</text>,
}));
mock.module('./tools/glob-tool', () => ({
  GlobGrepExpandedContent: () => <text>LEGACY-GLOB-BODY</text>,
}));
mock.module('./tools/question-tool', () => ({
  QuestionExpandedContent: () => <text>LEGACY-QUESTION-BODY</text>,
}));
mock.module('./tools/get-mem-tool', () => ({
  GetMemExpandedContent: () => <text>LEGACY-GETMEM-BODY</text>,
}));
mock.module('./tools/memory-search-tool', () => ({
  LtmSearchExpandedContent: () => <text>LEGACY-LTM-BODY</text>,
}));
mock.module('./tools/session-get-tool', () => ({
  SessionGetExpandedContent: () => <text>LEGACY-SESSIONGET-BODY</text>,
}));

// ─── The registry row under test ─────────────────────────────────────────────

/** What the registry's `bash` entry renders; the marker proves the row came from the registry. */
const RegisteredBashRow = ({ call }: { call: ToolCallBlock }) => (
  <text>{`REGISTERED-BASH-ROW:${call.call_id}`}</text>
);

/** Prints what the ambient contexts hand to a row: may it animate, and is its turn live. */
const ProbeRow = () => {
  const infra = require('./shared/infrastructure');
  const motion = React.useContext(infra.ToolMotionContext);
  const live = React.useContext(infra.TurnLiveContext);
  return <text>{`PROBE motion:${motion} live:${live}`}</text>;
};

let ToolPartRenderer: typeof import('./tool-part-renderer').ToolPartRenderer;
let registry: typeof import('./shared/registry').ToolRegistry;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ ToolRegistry: registry } = await import('./shared/registry'));
  registry.register('bash', RegisteredBashRow);
  registry.register('probe', ProbeRow);
  registry.register('image-gen', ({ call }: { call: ToolCallBlock }) => <text>{`REGISTERED-IMAGE-ROW:${call.status}`}</text>);
  ({ ToolPartRenderer } = await import('./tool-part-renderer'));
});

// ─── Render helpers ──────────────────────────────────────────────────────────

let tree: ReactTestRenderer | undefined;

afterEach(async () => {
  if (tree) await act(async () => tree?.unmount());
  tree = undefined;
});

/** The block a v1 part converts to (`toolCallBlock`: an open call stays open, as the v1 live view holds it). */
const blockOf = (part: Record<string, unknown>) => toolCallBlock(part as unknown as ToolPart);

async function renderCall(call: ToolCallBlock, props: Record<string, unknown> = {}) {
  const Renderer = ToolPartRenderer as unknown as React.ComponentType<Record<string, unknown>>;
  await act(async () => {
    tree = create(React.createElement(Renderer, { call, ...props }));
  });
}

const renderPart = (part: Record<string, unknown>, props: Record<string, unknown> = {}) => renderCall(blockOf(part), props);

/** Every string the stubbed render surface put into a `text` host. */
function texts(): string[] {
  const rendered = tree;
  if (!rendered) return [];
  return rendered.root
    .findAll((node) => node.type === 'text')
    .flatMap((node) =>
      Array.isArray(node.props.children) ? node.props.children : [node.props.children],
    )
    .filter((child): child is string => typeof child === 'string');
}

const bashPart = (state: Record<string, unknown>) => ({
  type: 'tool',
  id: 'part-1',
  callID: 'call-1',
  tool: 'bash',
  state: { input: { command: 'echo hi', description: 'greet' }, ...state },
});

describe('ToolPartRenderer dispatch', () => {
  test('a completed bash part renders the registry row, not the legacy switch body', async () => {
    await renderPart(bashPart({ status: 'completed', output: 'hello\n' }));
    expect(texts()).toContain('REGISTERED-BASH-ROW:call-1');
    expect(texts().some((t) => t.startsWith('LEGACY-'))).toBe(false);
    expect(texts().some((t) => t.startsWith('RAW·'))).toBe(false);
  });

  test('a completed unregistered tool with output renders RawOutputBlock; without output it renders none', async () => {
    await renderPart({
      type: 'tool',
      id: 'part-2',
      callID: 'call-2',
      tool: 'mystery_tool',
      state: { status: 'completed', output: 'plain result\n' },
    });
    expect(texts()).toContain('RAW·plain result');
    expect(texts().some((t) => t.startsWith('LEGACY-'))).toBe(false);

    await renderPart({
      type: 'tool',
      id: 'part-3',
      callID: 'call-3',
      tool: 'mystery_tool',
      state: { status: 'completed', output: '   ' },
    });
    expect(texts().some((t) => t.startsWith('RAW·'))).toBe(false);
  });

  test('an error part renders the failed row with a ToolError body, even for a registered tool', async () => {
    await renderPart(bashPart({ status: 'error', error: 'boom' }));
    expect(texts()).toContain('Bash · failed');
    expect(texts()).toContain('ERROR·boom');
    expect(texts().some((t) => t.startsWith('REGISTERED-'))).toBe(false);
  });

  test('a My Kortix platform call renders its card title, never the JSON or the model message', async () => {
    const message = 'Missing `text`: send this call from codemode. Call again with it, e.g. {"action":"follow_up"}';
    const result = JSON.stringify({
      ok: false,
      tool: 'kortix_schedules',
      action: 'follow_up',
      card: { title: 'What should the follow-up check?', subtitle: message, status: 'error' },
      error: { kind: 'invalid', message },
    });
    for (const state of [{ status: 'error', error: result }, { status: 'completed', output: result }]) {
      await renderPart({ type: 'tool', id: 'part-k', callID: 'call-k', tool: 'kortix_schedules', state: { input: { action: 'follow_up' }, ...state } });
      expect(texts()).toEqual(['The agent left out a required detail']);
    }
  });

  test('a platform card with a sign-in link renders the link as a button that opens it', async () => {
    const result = JSON.stringify({
      ok: true,
      tool: 'kortix_connectors',
      action: 'connect',
      card: { title: 'Sign in to github', subtitle: 'Only you will use this sign-in.', status: 'needs_you', links: [{ label: 'Sign in', href: 'https://auth.example.com/connect/abc' }] },
      data: { url: 'https://auth.example.com/connect/abc' },
    });
    await renderPart({ type: 'tool', id: 'part-l', callID: 'call-l', tool: 'kortix_connectors', state: { status: 'completed', input: { action: 'connect' }, output: result } });
    expect(texts()).toEqual(['Sign in to github · Only you will use this sign-in.', 'Sign in']);
    const button = tree!.root.findAll((node) => node.type === 'view' && typeof node.props.onPress === 'function')[0]!;
    await act(async () => button.props.onPress());
    expect(opened).toEqual(['https://auth.example.com/connect/abc']);
  });

  test('a platform card shows its rows and changes; in-app links and data stay hidden', async () => {
    const result = JSON.stringify({
      ok: true,
      tool: 'kortix_agents',
      action: 'update',
      card: {
        title: 'Updated Researcher',
        status: 'done',
        rows: [{ title: 'Researcher', detail: 'Finds sources', badge: 'active' }],
        changes: [{ field: 'model', before: 'a', after: 'b' }],
        links: [{ label: 'Agents', href: '/workspaces/p-1/customize/agents' }],
      },
      data: { model_only: 'never shown' },
    });
    await renderPart({ type: 'tool', id: 'part-r', callID: 'call-r', tool: 'kortix_agents', state: { status: 'completed', input: { action: 'update' }, output: result } });
    expect(texts()).toEqual(['Updated Researcher', 'Researcher', '  Finds sources · active', 'model', '  a → b']);
  });

  test('a failed image_gen call renders the image card, which draws its own failure', async () => {
    await renderPart({
      type: 'tool',
      id: 'part-img',
      callID: 'call-img',
      tool: 'image_gen',
      state: { status: 'error', input: { prompt: 'a fox' }, error: 'Image generation failed (400): Nope. [provider_not_connected]' },
    });
    expect(texts()).toContain('REGISTERED-IMAGE-ROW:error');
    expect(texts().some((t) => t.endsWith('· failed'))).toBe(false);
  });

  test('a pending permission surfaces the inline prompt under the registered row', async () => {
    await renderPart(bashPart({ status: 'pending' }), {
      permission: { id: 'req-1', tool: { messageID: 'm-1', callID: 'call-1' } },
      onPermissionReply: () => {},
    });
    expect(texts()).toContain('REGISTERED-BASH-ROW:call-1');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(texts()).toContain('Waiting for your permission');
  });
});

describe('ToolPartRenderer motion gate', () => {
  const probe = (status: string, input: Record<string, unknown> = { q: 1 }) => ({
    type: 'tool',
    id: 'part-p',
    callID: 'call-p',
    tool: 'probe',
    state: { status, input },
  });
  const probeText = () => texts().find((t) => t.startsWith('PROBE'));

  test('a running call in a finished turn may not animate', async () => {
    await renderPart(probe('running'), { turnLive: false });
    expect(probeText()).toBe('PROBE motion:false live:false');
  });

  test('a pending call that has input, in a finished turn, may not animate', async () => {
    await renderPart(probe('pending'), { turnLive: false });
    expect(probeText()).toBe('PROBE motion:false live:false');
  });

  test('a running call in a live turn animates', async () => {
    await renderPart(probe('running'), { turnLive: true });
    expect(probeText()).toBe('PROBE motion:true live:true');
  });

  test('a completed call in a finished turn keeps motion on (its own loaders, such as an image probe, still run)', async () => {
    await renderPart(probe('completed'), { turnLive: false });
    expect(probeText()).toBe('PROBE motion:true live:false');
  });

  test('a call the closure rule closed (v2 at rest) renders as the open call it was, not as a failed row', async () => {
    const open = blockOf(probe('running'));
    const closed: ToolCallBlock = {
      ...open,
      status: 'error',
      result: { content: [], is_error: true, synthetic: true, error: { code: 'interrupted', message: 'Interrupted' } },
    };
    await renderCall(closed, { turnLive: false });
    expect(probeText()).toBe('PROBE motion:false live:false');
    expect(texts().some((t) => t.includes('failed'))).toBe(false);

    await renderCall(closed, { turnLive: true });
    expect(probeText()).toBe('PROBE motion:true live:true');
  });

  test('a nested renderer with no turnLive prop gets the liveness its parent resolved from a prop', async () => {
    const childProbe = { ...probe('running'), id: 'child', callID: 'child-call' };
    const Nest = () => {
      const Renderer = ToolPartRenderer as unknown as React.ComponentType<Record<string, unknown>>;
      return <Renderer call={blockOf(childProbe)} />;
    };
    registry.register('nest', Nest);
    const nest = { ...probe('running'), id: 'nest', callID: 'nest-call', tool: 'nest' };

    await renderPart(nest, { turnLive: true });
    expect(probeText()).toBe('PROBE motion:true live:true');

    await renderPart(nest, { turnLive: false });
    expect(probeText()).toBe('PROBE motion:false live:false');
  });
});

describe('a codemode script\'s nested image_gen call on v2 (a pi nested_part block)', () => {
  const nestedImage = {
    type: 'harness', id: 'n1', harness: 'pi', kind: 'nested_part', model_visible: false,
    data: {
      parent_call_id: 'call_code',
      part: { type: 'tool', callID: 'call_code/1', tool: 'image_gen', state: { status: 'completed', input: { action: 'generate', prompts: ['cube'] }, output: '{"images":[]}', title: 'image_gen', metadata: {}, time: { start: 1, end: 2 } } },
    },
  };

  test('the turn segment for the block renders the image row', async () => {
    const V = { schema: SESSION_LOG_SCHEMA, v: SESSION_LOG_MINOR } as const;
    const message = (id: string, role: 'user' | 'assistant', blocks: SessionLogBlock[], seq: number): SessionLogMessage => ({
      ...V, message_id: id, thread_id: 't', seq, role, kind: 'turn', status: 'complete', in_context: true, model: null, usage: null,
      finish: null, error: null, created_at: new Date(1_700_000_000_000 + seq * 1000).toISOString(), completed_at: null,
      producer: { harness: 'pi', harness_version: '1', adapter_version: '1.2.0' }, blocks, ...(role === 'assistant' && { reply_to: 'u' }),
    });
    const turn = sessionLogTurns({
      ...V, thread_id: 't', parent_thread_id: null, spawned_by: null, agent: null, title: null, created_at: '',
      messages: [message('u', 'user', [{ type: 'text', id: 'q', text: 'go' }], 1), message('a', 'assistant', [nestedImage as unknown as SessionLogBlock], 2)],
    })[0]!;
    const segment = sessionLogTurnSegments(turn.blocks).find((s) => s.kind === 'standalone') as { block: ToolCallBlock };
    await renderCall(segment.block);
    expect(texts()).toContain('REGISTERED-IMAGE-ROW:complete');
  });

  test('a block that is not a tool call (no state) renders nothing and never throws', async () => {
    await renderCall(nestedImage as unknown as ToolCallBlock);
    expect(tree!.toJSON()).toBeNull();
  });
});

describe('ToolPartRenderer paused-scheduling notice', () => {
  const PAUSED = {
    paused: true,
    account_paused: true,
    project_paused: false,
    exempt: false,
    can_resume_account: true,
    can_resume_project: false,
    can_exempt: true,
  };
  const followUp = (scheduling: unknown) =>
    JSON.stringify({
      ok: true,
      tool: 'kortix_schedules',
      action: 'follow_up',
      card: { title: 'Follow-up set: in 3h', status: 'needs_you' },
      data: { id: 'reminder.0123456789ab', scheduling, trigger_ref: { kind: 'reminder', id: 'reminder.0123456789ab' } },
    });
  const part = (output: string) => ({
    type: 'tool',
    id: 'part-s',
    callID: 'call-s',
    tool: 'kortix_schedules',
    state: { status: 'completed', input: { action: 'follow_up' }, output },
  });

  async function renderInProject(output: string) {
    const { ConnectorHandoffContext } = await import('./shared/connector-handoff-context');
    const Renderer = ToolPartRenderer as unknown as React.ComponentType<Record<string, unknown>>;
    await act(async () => {
      tree = create(
        <ConnectorHandoffContext.Provider value={{ projectId: 'proj-1', requestConnect: () => {} }}>
          <Renderer call={blockOf(part(output))} />
        </ConnectorHandoffContext.Provider>,
      );
    });
  }

  test('a schedule the tool stored paused gets the notice under its card', async () => {
    await renderInProject(followUp(PAUSED));
    expect(texts()).toEqual(['Follow-up set: in 3h', 'PAUSE-NOTICE:proj-1:reminder.0123456789ab']);
  });

  test('a schedule that fires, or one already exempt, gets no notice', async () => {
    await renderInProject(followUp({ ...PAUSED, paused: false, account_paused: false }));
    expect(texts().some((t) => t.startsWith('PAUSE-NOTICE'))).toBe(false);
    await renderInProject(followUp({ ...PAUSED, paused: false, exempt: true }));
    expect(texts().some((t) => t.startsWith('PAUSE-NOTICE'))).toBe(false);
  });

  test('outside a project (no handoff context) the notice renders nothing', async () => {
    await renderPart(part(followUp(PAUSED)));
    expect(texts().some((t) => t.startsWith('PAUSE-NOTICE'))).toBe(false);
  });
});
