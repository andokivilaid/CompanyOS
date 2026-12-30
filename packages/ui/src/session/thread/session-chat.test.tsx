import { IntlTestProvider } from '../../test-utils/intl';
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, mock, spyOn, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { SidebarProvider } from '../../primitives/sidebar';
import type { ChangeRequest, CreateSessionPromptInput, SessionLogMessage, SessionLogPage, SessionLogThread, SessionMessageAuthors, SessionPrompt, SessionSentPrompt, SessionTurnOutcome } from '@kortix/sdk';
import { defaultUiMessages as enMessages } from '../../i18n';
import { TestUiHost } from '../../test-utils/ui-host';
import { TranscriptRowsContext, type TranscriptRows } from './transcript-rows';
import { sessionAuditKey } from '../panel/session-audit-shared';

const ROUTE = { id: 'project-fixture', sessionId: 'project-session-fixture' };
import { TurnErrorDisplay } from '../status/session-error-banner';
import type { SessionChatInputProps } from '../composer/composer';
import type { UseSessionResult } from '@kortix/sdk/react';

const realSdk = await import('@kortix/sdk/react');
const { KortixWorkspaceProvider } = realSdk;
const { configureKortix } = await import('@kortix/sdk');
const baseFixtureMessages = [
  {
    info: { id: 'user-fixture', role: 'user', time: { created: 1 } },
    parts: [{ id: 'text-fixture', type: 'text', text: 'synthetic prompt' }],
  },
  {
    info: {
      id: 'assistant-fixture',
      role: 'assistant',
      parentID: 'user-fixture',
      agent: 'build',
      time: { created: 2 },
    },
    parts: [{ id: 'answer-fixture', type: 'text', text: 'synthetic answer' }],
  },
];
let fixtureMessages: any[] = baseFixtureMessages;
const OPEN_THOUGHT = { id: 'thought-fixture', type: 'reasoning', text: 'synthetic thought', time: { start: 2 } };
const RUNNING_CALL = { id: 'call-fixture', type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'running', input: { command: 'ls' }, time: { start: 3 } } };
const userFixture = (id: string, text: string) => ({
  info: { id, role: 'user', time: { created: 1 } },
  parts: [{ id: `${id}-text`, type: 'text', text }],
});
let inboxPrompts: SessionPrompt[] = [];
/** True: the chat reads the real inbox (`useSessionPrompts`: its query cache and control stream). */
let realInbox = false;
// Kept before `mock.module` below rewrites the namespace in place.
const realUseSessionPrompts = realSdk.useSessionPrompts;
const realUseSessionLogThread = realSdk.useSessionLogThread;
/** The thread a chat with a `sessionState` draws. */
let logThread: SessionLogThread | null = null;
let runtimeSession: { data: { id: string; directory?: string }; isFetched: boolean } = { data: { id: 'session-fixture' }, isFetched: true };
let enqueuePrompt = async (_input: CreateSessionPromptInput): Promise<unknown> => undefined;
let readInboxPrompts = async (): Promise<{ prompts: SessionPrompt[]; sent?: SessionSentPrompt[] }> => ({ prompts: [] });
const rootSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...rootSdk,
  listSessionPrompts: () => readInboxPrompts(),
}));
let busy = false;
/** With `busy`: the prompt the projection names, null when it names none. */
let workingTurnId: string | null = 'user-fixture';
/** With `busy`: the prompt is only on its way to the runtime. */
let pendingDelivery = false;
let persistedOutcome: SessionTurnOutcome = {};
let auditPending = false;
let messageAuthors: SessionMessageAuthors | undefined;
/** The `useRuntimeCommands` query's `data`: `undefined` while it loads, the list once it has answered. */
let runtimeCommandsData: { name: string }[] | undefined = [];
/** The `data` the agent-scoped call (`useRuntimeCommands({ agent })`) sees — same cache today, its own hook instance. */
let agentCommandsData: { name: string }[] | undefined = [];
/** The options the last render passed to `useRuntimeAgents`. */
let runtimeAgentsArgs: { directory?: string; projectId?: string | null } | undefined;
/** The props the last render handed the composer — the host-wire observables. */
let composerProps: { commandsResolved?: boolean; isSending?: boolean; selectedAgent?: string | null; onSend?: SessionChatInputProps['onSend']; onStop?: SessionChatInputProps['onStop']; onModelChange?: SessionChatInputProps['onModelChange']; onAgentChange?: SessionChatInputProps['onAgentChange']; onCommand?: SessionChatInputProps['onCommand']; selectedModel?: SessionChatInputProps['selectedModel'] } | undefined;
// Query data keeps its reference between renders, as react-query's does.
const RUNTIME_AGENTS = { data: [{ name: 'build' }] };
let runtimeProviders: { data: unknown; isLoading: boolean } = { data: [], isLoading: false };
mock.module('@kortix/sdk/react', () => ({
  ...realSdk,
  useSessionTurnOutcome: () => persistedOutcome,
  useSessionMessages: () => fixtureMessages,
  useSessionLogThread: (...args: Parameters<typeof realUseSessionLogThread>) => {
    const read = realUseSessionLogThread(...args);
    return logThread ?? read;
  },
  useSessionSync: () => ({
    messages: fixtureMessages,
    freshness: 'fresh',
    isLoading: false,
    hasOlder: false,
    isLoadingOlder: false,
    loadOlder: async () => {},
  }),
  useRuntimeReady: () => true,
  useRuntimeSession: () => runtimeSession,
  useRuntimeAgents: (opts?: { directory?: string; projectId?: string | null }) => {
    runtimeAgentsArgs = opts;
    return RUNTIME_AGENTS;
  },
  useRuntimeCommands: (opts?: { agent?: string }) => ({
    data: opts !== undefined ? agentCommandsData : runtimeCommandsData,
  }),
  useRuntimeProviders: () => runtimeProviders,
  useRuntimeSessions: () => ({ data: [] }),
  useRuntimeConfig: () => ({ data: {} }),
  useProjectConfig: () => ({}),
  useSessionPrompts: (projectId?: string, sessionId?: string) =>
    realInbox
      ? realUseSessionPrompts(projectId, sessionId)
      : { prompts: inboxPrompts, refetch: async () => {}, hold: async () => ({ prompts: inboxPrompts }), enqueue: (input: CreateSessionPromptInput) => enqueuePrompt(input) },
  useSessionMessageAuthors: () => ({ data: messageAuthors }),
  // The session tip asks for the person's paired machines; the stubbed fetch answers one object for every route.
  useTunnelConnections: () => ({ data: [], isSuccess: true, isPending: false }),
  useFeatureFlag: () => ({ enabled: true, isLoading: false }),
  useSessionWorking: () => ({
    state: busy ? 'working' : 'idle',
    source: 'server',
    turnId: busy ? workingTurnId : null,
    serverOpenTurnToken: busy && !pendingDelivery ? 'turn-token' : null,
    ...(pendingDelivery ? { pendingDelivery: true } : {}),
  }),
}));
// The viewer and the route come from TestUiHost.
mock.module('../header/session-site-header', () => ({
  SessionSiteHeader: () => null,
}));
mock.module('../prompts/session-approval-prompt', () => ({
  SessionApprovalPrompt: () =>
    auditPending ? <button type="button">Approve this call</button> : null,
}));
mock.module('../prompts/session-permission-prompt', () => ({
  SessionPermissionPrompt: () => null,
}));
mock.module('../composer/composer', () => ({
  COMPOSER_SHELL_CLASS: '',
  COMPOSER_RAISED_CARD_CLASS: '',
  Composer: (props: {
    aboveSlot?: React.ReactNode;
    inputSlot?: React.ReactNode;
    lockForApproval?: boolean;
    commandsResolved?: boolean;
    isSending?: boolean;
    selectedAgent?: string | null;
    onSend?: SessionChatInputProps['onSend'];
    onModelChange?: SessionChatInputProps['onModelChange'];
    onAgentChange?: SessionChatInputProps['onAgentChange'];
    onCommand?: SessionChatInputProps['onCommand'];
    selectedModel?: SessionChatInputProps['selectedModel'];
  }) => {
    composerProps = props;
    return (
      <div>
        {props.aboveSlot}
        {props.inputSlot}
        <textarea aria-label="Message" disabled={props.lockForApproval} />
        <button type="button" disabled={props.lockForApproval}>
          Send
        </button>
      </div>
    );
  },
}));
// The outcome footer reads change requests only for a viewer with git read
// access (#10894). This viewer has it; every other probe answers as before.
const realProjectCan = await import('../../internal/lib/use-project-can');
const { PROJECT_ACTIONS: actions } = await import('../../internal/lib/project-actions');
mock.module('../../internal/lib/use-project-can', () => ({
  ...realProjectCan,
  useProjectCan: (projectId: string | undefined, action: string, options?: { accountId?: string }) =>
    action === actions.PROJECT_GITOPS_READ
      ? { allowed: true, reason: null, isLoading: false, isError: false }
      : realProjectCan.useProjectCan(projectId, action, options),
}));
// Every transcript row the chat renders, counted per turn id: a settled row
// that renders again while only the trailing answer streams is wasted work.
const realTranscript = await import('./transcript');
// `mock.module` rewrites the imported namespace in place: keep the real row first.
const RealTranscriptTurnRow = realTranscript.TranscriptTurnRow;
type TranscriptTurnRowProps = ComponentProps<typeof RealTranscriptTurnRow>;
const rowRenders = new Map<string, number>();
const lastRowProps = new Map<string, TranscriptTurnRowProps>();
mock.module('./transcript', () => ({
  ...realTranscript,
  TranscriptTurnRow: (props: TranscriptTurnRowProps) => {
    rowRenders.set(props.turnId, (rowRenders.get(props.turnId) ?? 0) + 1);
    lastRowProps.set(props.turnId, props);
    return <RealTranscriptTurnRow {...props} />;
  },
}));
const { SessionChat, deriveTurnErrorAbortState, deriveTurnErrorPresentation } =
  await import('./session-chat');
const sdk = await import('@kortix/sdk');
const { changeRequestKeys } = await import(
  '../../files/project/hooks/use-change-requests'
);

/** A turn whose one reply carries `error`, as the transcript reads it (the `fromV1` view, grouped). */
const errorTurn = (error?: unknown) => {
  const { sessionLogOfV1Rows, sessionLogTurns } = sdk;
  const rows = [
    { info: { id: 'msg_u', sessionID: 'ses', role: 'user', time: { created: 1 } }, parts: [] },
    {
      info: { id: 'msg_a', sessionID: 'ses', role: 'assistant', parentID: 'msg_u', time: { created: 2, completed: 3 }, ...(error ? { error } : {}) },
      parts: [{ id: 'prt_a', sessionID: 'ses', messageID: 'msg_a', type: 'text', text: 'x' }],
    },
  ];
  return sessionLogTurns(sessionLogOfV1Rows('kses', 'ses', rows as never).threads[0]!)[0]!;
};

const changeRequestFixture = (): ChangeRequest => ({
  cr_id: 'cr-fixture',
  account_id: 'account-fixture',
  project_id: 'project-fixture',
  number: 7,
  title: 'synthetic files reorder',
  description: 'a synthetic change request for the outcome pin',
  base_ref: 'main',
  head_ref: 'cr/synthetic',
  status: 'open',
  head_commit_sha: null,
  base_commit_sha: null,
  origin_session_id: 'project-session-fixture',
  created_by: 'agent-fixture',
  merged_at: null,
  merged_by: null,
  merge_commit_sha: null,
  closed_at: null,
  closed_by: null,
  metadata: {},
  created_at: new Date(2000).toISOString(),
  updated_at: new Date(2000).toISOString(),
});

const seedSessionChangeRequests = (client: QueryClient, crs: ChangeRequest[]) =>
  client.setQueryData(
    changeRequestKeys.sessionList('project-fixture', 'project-session-fixture'),
    { change_requests: crs },
  );

describe('SessionChat turn error presentation', () => {
  test('aborted turn stays silent without a control-plane notice', () => {
    const state = deriveTurnErrorAbortState(
      errorTurn({ name: 'AbortError', data: { reason: 'user' } }),
    );
    expect(state).toEqual({ isAbort: true });
    const row = deriveTurnErrorPresentation({ turnError: 'Aborted', ...state, notice: null });
    expect(row).toEqual({ text: 'Aborted', isAbort: true, suggestion: undefined });
    expect(
      renderToStaticMarkup(
        createElement(TurnErrorDisplay, { errorText: row.text, isAbort: row.isAbort }),
      ),
    ).toBe('');
  });

  test('failed turn is not mistaken for an abort when its prose mentions one', () => {
    const state = deriveTurnErrorAbortState(
      errorTurn({ name: 'Error', data: { message: 'upstream aborted connection' } }),
    );
    expect(state).toEqual({ isAbort: false });
    const row = deriveTurnErrorPresentation({
      turnError: 'upstream aborted connection',
      ...state,
      notice: null,
    });
    expect(row).toEqual({
      text: 'upstream aborted connection',
      isAbort: false,
      suggestion: undefined,
    });
    expect(
      renderToStaticMarkup(
        createElement(TurnErrorDisplay, { errorText: row.text, isAbort: row.isAbort }),
      ),
    ).toContain('upstream aborted connection');
  });

  test('clean turn has no error row', () => {
    const state = deriveTurnErrorAbortState(errorTurn());
    expect(state).toEqual({ isAbort: false });
    const row = deriveTurnErrorPresentation({ turnError: undefined, ...state, notice: null });
    expect(row).toEqual({ text: undefined, isAbort: false, suggestion: undefined });
    expect(row.text).toBeUndefined();
  });
});

describe('SessionChat transcript rows', () => {
  const renderChat = (client = new QueryClient(), rows: TranscriptRows | null = null) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <IntlTestProvider locale="en" messages={enMessages} onError={() => {}}>
          <TestUiHost params={ROUTE} viewerId="viewer-1">
            <SidebarProvider>
              <TranscriptRowsContext.Provider value={rows}>
                <SessionChat
                  sessionId="session-fixture"
                  projectId="project-fixture"
                  projectSessionId="project-session-fixture"
                />
              </TranscriptRowsContext.Provider>
            </SidebarProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  describe('a prompt on its way, then running (KRTX-6061)', () => {
    const ROWS: TranscriptRows = { agent: 'Kortix', owner: null, unknownAuthor: 'Someone', messagesOnly: true };
    const markupOf = (messages: typeof fixtureMessages, pending: boolean, rows: TranscriptRows | null = ROWS) => {
      busy = true;
      pendingDelivery = pending;
      fixtureMessages = messages;
      try {
        return renderChat(undefined, rows);
      } finally {
        busy = false;
        pendingDelivery = false;
        fixtureMessages = baseFixtureMessages;
      }
    };

    test.each([
      ['no message in the transcript yet', []],
      ['an unanswered prompt', [baseFixtureMessages[0]]],
    ] as const)('%s: the orb of a messages-only thread says it starts, then that the agent types', (_name, messages) => {
      const waiting = markupOf([...messages], true);
      expect(waiting).toContain('aria-label="Starting…"');
      expect(waiting).not.toContain('Kortix is typing…');
      const running = markupOf([...messages], false);
      expect(running).toContain('aria-label="Kortix is typing…"');
      expect(running).not.toContain('Starting…');
    });

    test('the scroll button says that the agent works only once it does', () => {
      const LABEL = 'Scroll to the latest. The agent is working';
      expect(markupOf([baseFixtureMessages[0]], true, null)).not.toContain(LABEL);
      expect(markupOf([baseFixtureMessages[0]], false, null)).toContain(LABEL);
    });
  });

  test('persisted failures render without a transcript message and deduplicate last_ended', () => {
    fixtureMessages = [];
    persistedOutcome = {
      recent_failures: [{ message_id: 'install-prompt', ended_at: null, error: { name: 'Error', message: 'synthetic install failure' } }],
      last_ended: { turn_token: 'install-turn', message_id: 'install-prompt', end_reason: 'failed', ended_at: null, error: { name: 'Error', message: 'synthetic install failure' } },
    };
    try {
      expect(renderChat().split('synthetic install failure').length - 1).toBe(1);
      persistedOutcome = { last_ended: { turn_token: 'early-turn', end_reason: 'failed', ended_at: null, error: { name: 'Error', message: 'synthetic early failure' } } };
      expect(renderChat()).toContain('synthetic early failure');
    } finally {
      fixtureMessages = baseFixtureMessages;
      persistedOutcome = {};
    }
  });

  test('unknown persisted failures render after settling even without a transcript', () => {
    fixtureMessages = [];
    persistedOutcome = { atMs: 100000, recent_failures: [{ message_id: 'install-unknown', ended_at: new Date(0).toISOString(), error: null }] };
    try {
      expect(renderChat()).toContain('Agent turn failed. No reason was reported.');
      persistedOutcome = { last_ended: { turn_token: 'unknown-early', end_reason: 'failed', ended_at: null } };
      expect(renderChat()).toContain('Agent turn failed. No reason was reported.');
      persistedOutcome = { atMs: 100001, recent_failures: [{ message_id: 'install-provisional', ended_at: new Date(100000).toISOString(), error: null }] };
      expect(renderChat()).not.toContain('Agent turn failed. No reason was reported.');
    } finally {
      fixtureMessages = baseFixtureMessages;
      persistedOutcome = {};
    }
  });

  // An edit rewinds the failed message and sends a new one; the ledger keeps the
  // old failure under a message id the transcript no longer holds.
  test('a persisted failure clears once a later message is sent, as after an edit', () => {
    persistedOutcome = { atMs: 100000, recent_failures: [{ message_id: 'rewound-prompt', ended_at: new Date(0).toISOString(), error: null }] };
    try {
      fixtureMessages = baseFixtureMessages;
      expect(renderChat()).not.toContain('Agent turn failed. No reason was reported.');
      persistedOutcome = { atMs: 100000, recent_failures: [{ message_id: 'rewound-prompt', ended_at: new Date(50).toISOString(), error: null }] };
      expect(renderChat()).toContain('Agent turn failed. No reason was reported.');
    } finally {
      persistedOutcome = {};
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('persisted failures already represented by transcript rows are not repeated', () => {
    persistedOutcome = { recent_failures: [{ message_id: 'user-fixture', ended_at: null, error: { name: 'Error', message: 'synthetic persisted failure' } }] };
    try {
      fixtureMessages = [];
      expect(renderChat().split('synthetic persisted failure').length - 1).toBe(1);
      fixtureMessages = baseFixtureMessages;
      expect(renderChat().split('synthetic persisted failure').length - 1).toBe(1);
      persistedOutcome = { last_ended: { turn_token: 'done', end_reason: 'completed', ended_at: null, error: { name: 'Error', message: 'stale completed error' } } };
      expect(renderChat()).not.toContain('stale completed error');
      persistedOutcome = { last_ended: { turn_token: 'stop', end_reason: 'failed', ended_at: null, error: { name: 'AbortError', message: 'Aborted' } } };
      expect(renderChat()).not.toContain('Aborted');
    } finally {
      persistedOutcome = {};
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('an audit-pending executor call leaves the editor and send enabled beside its approval action', () => {
    auditPending = true;
    busy = true;
    const client = new QueryClient();
    client.setQueryData(sessionAuditKey('project-fixture', 'project-session-fixture'), {
      actions: [
        { execution_id: 'synthetic-execution', status: 'pending_approval', resolved_at: null },
      ],
    });
    try {
      const markup = renderChat(client);
      expect(markup).toContain('Approve this call');
      expect(markup).toContain('<textarea aria-label="Message"></textarea>');
      expect(markup).toContain('>Send</button>');
    } finally {
      auditPending = false;
      busy = false;
    }
  });

  describe('a running turn beside a request that waits on the person', () => {
    const { qk } = realSdk;
    /** The prompt was sent at 1 ms; the reply runs a call, so its live line says what the agent does. */
    const busyMarkup = (request: { call?: object; ask?: object }) => {
      const client = new QueryClient();
      client.setQueryData(sessionAuditKey('project-fixture', 'project-session-fixture'), { actions: request.call ? [request.call] : [] });
      client.setQueryData(qk.project.asks('project-fixture'), { asks: request.ask ? [request.ask] : [], total: request.ask ? 1 : 0 });
      busy = true;
      fixtureMessages = [baseFixtureMessages[0], { ...baseFixtureMessages[1], parts: [RUNNING_CALL] }];
      try {
        return renderChat(client);
      } finally {
        busy = false;
        fixtureMessages = baseFixtureMessages;
      }
    };
    const at = new Date(5).toISOString();
    const call = { execution_id: 'synthetic-execution', action: 'mail.send', status: 'pending_approval', at, resolved_at: null };
    const access = {
      id: 'access:1', kind: 'access', session_id: 'project-session-fixture', surface_session_id: 'project-session-fixture',
      session_title: null, request_id: '1', title: 'Access', asked_at: at, expires_at: null,
      access: { colleague: 'synthetic task', connectors: [], secrets: ['SYNTHETIC_KEY'] },
    };
    const grant = { ...access, id: 'grant:1', kind: 'grant', access: undefined, grant: { requester_type: 'agent', agent_name: null, resource_type: 'connector', resource_id: 'mail', level: 'use', reason: null } };
    const BUSY = 'Working on the computer';

    test.each([['connector approval', { call }], ['colleague access', { ask: access }], ['standing access', { ask: grant }]] as const)(
      'a pending %s replaces the live line',
      (_name, request) => {
        expect(busyMarkup(request)).not.toContain(BUSY);
      },
    );

    test.each([
      ['no request', {}],
      ['an answered approval', { call: { ...call, status: 'ok', resolved_at: at } }],
      ['an expired approval', { call: { ...call, status: 'expired' } }],
      ['an approval from before this turn', { call: { ...call, at: new Date(0).toISOString() } }],
      ["another session's access request", { ask: { ...access, session_id: 'worker-session' } }],
    ] as const)('%s keeps the live line', (_name, request) => {
      expect(busyMarkup(request)).toContain(BUSY);
    });
  });

  test.each(['queued', 'failed', 'missing', 'delivered'] as const)('a lost queue ACK waits for the inbox verdict: %s', async (state) => {
    const { runComposerSend, captureAttachmentSubmission } = await import('../composer/attachment-submission');
    let releaseLookup!: (result: { prompts: SessionPrompt[]; sent?: SessionSentPrompt[] }) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => { lookupStarted = resolve; });
    const verdict = new Promise<{ prompts: SessionPrompt[]; sent?: SessionSentPrompt[] }>((resolve) => { releaseLookup = resolve; });
    let queuedInput!: CreateSessionPromptInput;
    enqueuePrompt = async (input) => {
      queuedInput = input;
      throw new Error('synthetic lost ACK');
    };
    readInboxPrompts = () => { lookupStarted(); return verdict; };
    const controller = {
      attachments: [],
      reclaim: () => {},
      submit: () => {},
      retry: () => {},
      forget: () => {},
      whenReady: async () => [],
    };
    const submission = captureAttachmentSubmission([], controller)!;
    const states: string[] = [];
    try {
      renderChat();
      const sent = runComposerSend({
        submission,
        controller,
        active: new Set(),
        send: () => composerProps!.onSend!('synthetic queued prompt'),
        onSent: () => states.push('accepted'),
        onFailed: () => states.push('restored'),
      });
      await started;
      // Give the old synchronous failure path time to restore the draft.
      await Promise.resolve();
      await Promise.resolve();
      expect(states).toEqual([]);
      // `delivered`: the agent took the prompt before the lookup ran, so it
      // left `prompts` and is listed in `sent` under this send's wire id.
      releaseLookup(state === 'delivered'
        ? { prompts: [], sent: [{ message_id: queuedInput.messageId, prompt_id: 'synthetic-prompt' } as SessionSentPrompt] }
        : { prompts: state === 'missing' ? [] : [{
          prompt_id: 'synthetic-prompt',
          client_message_id: queuedInput.clientMessageId,
          state,
        } as SessionPrompt] });
      await sent;
      expect(states).toEqual([state === 'queued' || state === 'delivered' ? 'accepted' : 'restored']);
    } finally {
      releaseLookup?.({ prompts: [] });
      enqueuePrompt = async () => undefined;
      readInboxPrompts = async () => ({ prompts: [] });
    }
  });

  test('a mounted session shows the user and assistant text without a busy row when idle', () => {
    busy = false;
    const markup = renderChat();
    expect(markup).toContain('synthetic prompt');
    expect(markup).toContain('synthetic answer');
    expect(markup).not.toContain('data-testid="session-busy-indicator"');
  });

  // KRTX-6060: "Thinking" is a claim about the model. A session that starts, waits, runs a tool or
  // writes its answer is working (the composer says Stop), not thinking.
  const answerPart = { id: 'answer-fixture', type: 'text', text: 'synthetic answer' };
  test.each([
    ['the prompt has no reply yet', null, 0],
    ['the reply has not started', [], 0],
    ['a thought is open, before its first word', [{ ...OPEN_THOUGHT, text: '' }], 1],
    ['a thought is open', [OPEN_THOUGHT], 1],
    ['the thought ended', [{ ...OPEN_THOUGHT, time: { start: 2, end: 3 } }], 0],
    ['the answer streams after the thought', [OPEN_THOUGHT, answerPart], 0],
    ['the answer streams with no thought', [answerPart], 0],
    ['a tool runs', [RUNNING_CALL], 0],
    ['a tool runs after the thought', [OPEN_THOUGHT, RUNNING_CALL], 0],
  ] as const)('a working session says Thinking only while a thought is open: %s', (_name, parts, rows) => {
    busy = true;
    fixtureMessages = parts ? [baseFixtureMessages[0], { ...baseFixtureMessages[1], parts }] : [baseFixtureMessages[0]];
    try {
      const markup = renderChat();
      expect(markup).toContain('synthetic prompt');
      expect(markup.match(/>Thinking/g)?.length ?? 0).toBe(rows);
      if (rows) expect(markup).not.toContain('data-testid="session-working-row"');
      expect(markup).not.toContain('data-testid="session-busy-indicator"');
    } finally {
      busy = false;
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a confirmed turn stays visible between a partial reply and a delayed tool', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(70_001);
    const answer = { ...baseFixtureMessages[1], info: {
      ...baseFixtureMessages[1].info, time: { created: 2, completed: 3 },
    } };
    const working = 'data-testid="session-working-row"';
    busy = true;
    try {
      fixtureMessages = [baseFixtureMessages[0], answer];
      const restored = renderChat();
      expect(restored).toContain('synthetic answer');
      expect(restored).toContain(working);
      expect(restored).toContain('>Working</span>');
      expect(restored).toContain('1m 10s');
      expect(restored).not.toContain('Thinking');

      fixtureMessages = [baseFixtureMessages[0], { ...answer, parts: [answerPart, RUNNING_CALL] }];
      const tool = renderChat();
      expect(tool).toContain('Working on the computer');
      expect(tool).toContain('1m 10s');
      expect(tool).not.toContain(working);

      const queuedPrompt = userFixture('queued-fixture', 'synthetic queued follow-up');
      fixtureMessages = [baseFixtureMessages[0], answer, {
        ...queuedPrompt, info: { ...queuedPrompt.info, time: { created: 4 } },
      }];
      const queued = renderChat();
      expect(queued.split(working)).toHaveLength(2);
      expect(queued.indexOf('data-turn-id="user-fixture"')).toBeLessThan(queued.indexOf(working));
      expect(queued.indexOf(working)).toBeLessThan(queued.indexOf('data-turn-id="queued-fixture"'));

      for (const error of [
        { name: 'AbortError', data: { message: 'Stopped' } },
        { name: 'UnknownError', data: { message: 'Synthetic provider failure' } },
      ]) {
        fixtureMessages = [baseFixtureMessages[0], { ...answer, info: { ...answer.info, error } }];
        expect(renderChat()).not.toContain(working);
      }

      fixtureMessages = [baseFixtureMessages[0], answer];
      pendingDelivery = true;
      expect(renderChat()).not.toContain(working);
      pendingDelivery = false;
      busy = false;
      expect(renderChat()).not.toContain(working);
    } finally {
      clock.mockRestore();
      pendingDelivery = false;
      busy = false;
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a no_reply prompt shows its bubble with no Queued, Sending or Thinking', () => {
    const ask = 'Which region?';
    fixtureMessages = [];
    inboxPrompts = [
      {
        prompt_id: 'ask-1',
        client_message_id: 'c-ask-1',
        message_id: 'm-ask-1',
        text: ask,
        full_text: ask,
        state: 'delivering',
        placement: 'transcript',
        reason: null,
        no_reply: true,
        attempts: 0,
        last_error: null,
        created_at: '2026-01-01T00:00:00.000Z',
        available_at: '2026-01-01T00:00:00.000Z',
      } as SessionPrompt,
    ];
    try {
      const markup = renderChat();
      expect(markup).toContain('Which region?');
      expect(markup).not.toContain('Thinking');
      expect(markup).not.toContain('Sending');
      expect(markup).not.toContain('Queued');
    } finally {
      inboxPrompts = [];
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('inbox hook rows reach the mounted chat in queued and restored order', () => {
    const queuedPrompt = (id: string, text: string): SessionPrompt => ({
      prompt_id: id,
      client_message_id: `c-${id}`,
      message_id: `m-${id}`,
      text,
      full_text: text,
      state: 'queued',
      placement: 'composer',
      reason: 'turn_active',
      attempts: 0,
      last_error: null,
      created_at: '2026-01-01T00:00:00.000Z',
      available_at: '2026-01-01T00:00:00.000Z',
    });
    inboxPrompts = [
      queuedPrompt('queued', 'queued prompt'),
      queuedPrompt('restored', 'restored prompt'),
    ];
    try {
      const markup = renderChat();
      expect(markup.indexOf('queued prompt')).toBeGreaterThan(-1);
      expect(markup.indexOf('restored prompt')).toBeGreaterThan(markup.indexOf('queued prompt'));
      expect(markup).toContain('data-queued-prompt-id="restored"');
    } finally {
      inboxPrompts = [];
    }
  });
});

// Characterization of the moved turn-rendering sections (KRTX-355). Each case
// pins one section the transcript move must preserve, through the whole
// SessionChat render, so the same assertions hold before and after the move.
describe('SessionChat moved turn sections', () => {
  const renderChat = (client = new QueryClient()) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <IntlTestProvider locale="en" messages={enMessages} onError={() => {}}>
          <TestUiHost params={ROUTE} viewerId="viewer-1">
            <SidebarProvider>
              <SessionChat
                sessionId="session-fixture"
                projectId="project-fixture"
                projectSessionId="project-session-fixture"
              />
            </SidebarProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );

  test('a failed turn renders the transcript error row', () => {
    fixtureMessages = [
      userFixture('user-error', 'do the failing thing'),
      {
        info: {
          id: 'assistant-error',
          role: 'assistant',
          parentID: 'user-error',
          time: { created: 2 },
          error: { name: 'Error', data: { message: 'synthetic runtime failure' } },
        },
        parts: [],
      },
    ];
    try {
      const markup = renderChat();
      expect(markup).toContain('synthetic runtime failure');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a running compaction turn renders the compaction marker, not a user bubble', () => {
    fixtureMessages = [
      {
        info: { id: 'user-compaction', role: 'user', time: { created: 1 } },
        parts: [{ id: 'compaction-request', type: 'compaction' }],
      },
      {
        info: {
          id: 'assistant-compaction',
          role: 'assistant',
          parentID: 'user-compaction',
          summary: true,
          time: { created: 2 },
        },
        parts: [],
      },
    ];
    try {
      const markup = renderChat();
      // The running marker's label ("Freeing up context…" covers a reset and a summary alike).
      expect(markup).toContain('Freeing up context…');
      expect(markup).not.toContain('data-turn-pending');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a tool-call turn renders its burst in the steps section', () => {
    fixtureMessages = [
      userFixture('user-tool', 'run the synthetic command'),
      {
        info: {
          id: 'assistant-tool',
          role: 'assistant',
          parentID: 'user-tool',
          agent: 'build',
          time: { created: 2 },
        },
        parts: [
          {
            id: 'tool-part-fixture',
            type: 'tool',
            callID: 'call-tool-fixture',
            tool: 'bash',
            state: {
              status: 'completed',
              input: { command: 'echo synthetic-tool-output' },
              output: 'synthetic-tool-output',
            },
          },
        ],
      },
    ];
    try {
      const markup = renderChat();
      // The one call is its own row, in view, with no row over the turn (KRTX-5238).
      expect(markup).toContain('echo synthetic-tool-output');
      expect(markup).not.toContain('Worked');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  // A settled turn with steps, a `show` deliverable and a final message (KRTX-2113, KRTX-5238).
  const foldTurn = (userId: string) => [
    userFixture(userId, 'build the synthetic report'),
    {
      info: {
        id: `${userId}-assistant`,
        role: 'assistant',
        parentID: userId,
        agent: 'build',
        time: { created: 1_000, completed: 135_000 },
      },
      parts: [
        {
          id: `${userId}-bash`,
          type: 'tool',
          callID: `${userId}-call-bash`,
          tool: 'bash',
          state: { status: 'completed', input: { command: 'echo synthetic' }, output: 'synthetic' },
        },
        { id: `${userId}-interim`, type: 'text', text: 'Let me check the synthetic config.' },
        {
          id: `${userId}-bash-2`,
          type: 'tool',
          callID: `${userId}-call-bash-2`,
          tool: 'bash',
          state: { status: 'completed', input: { command: 'echo again' }, output: 'again' },
        },
        {
          id: `${userId}-show`,
          type: 'tool',
          callID: `${userId}-call-show`,
          tool: 'show',
          state: {
            status: 'completed',
            input: { type: 'text', title: 'Synthetic Deliverable', content: 'deliverable body' },
            output: '',
            metadata: {},
          },
        },
        { id: `${userId}-final`, type: 'text', text: 'Here is the synthetic final answer.' },
      ],
    },
  ];

  test('a settled turn reads in call order: the agent\'s words, its steps, the show card and the final text, nothing folded (KRTX-5238)', () => {
    fixtureMessages = foldTurn('user-fold');
    try {
      const markup = renderChat();
      // No row over the whole turn: Claude.ai draws none.
      expect(markup).not.toContain('Worked for');
      expect(markup).toContain('Synthetic Deliverable');
      expect(markup).toContain('Here is the synthetic final answer.');
      expect(markup).toContain('Let me check the synthetic config.');
      // Order: words → deliverable → final text, as they were said.
      const words = markup.indexOf('Let me check the synthetic config.');
      const card = markup.indexOf('Synthetic Deliverable');
      const final = markup.indexOf('Here is the synthetic final answer.');
      expect(words).toBeLessThan(card);
      expect(card).toBeLessThan(final);
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  const plumbingTurn = (userId: string, parts: unknown[]) => [
    userFixture(userId, 'answer from memory'),
    {
      info: {
        id: `${userId}-assistant`,
        role: 'assistant',
        parentID: userId,
        agent: 'build',
        time: { created: 1_000, completed: 5_000 },
      },
      parts,
    },
  ];
  const prune = (id: string) => ({
    id,
    type: 'tool',
    callID: `call-${id}`,
    tool: 'prune',
    state: { status: 'completed', input: {}, output: 'ok' },
  });

  test('a trailing plumbing-only burst does not hide the final text', () => {
    fixtureMessages = plumbingTurn('user-plumbing', [
      {
        id: 'plumbing-bash',
        type: 'tool',
        callID: 'call-plumbing-bash',
        tool: 'bash',
        state: { status: 'completed', input: { command: 'echo seen' }, output: 'seen' },
      },
      { id: 'plumbing-final', type: 'text', text: 'Synthetic answer after plumbing.' },
      prune('plumbing-prune'),
    ]);
    try {
      const markup = renderChat();
      // The trailing burst renders no row, so it cannot end the turn: the
      // text before it is still the final text.
      expect(markup).toContain('Synthetic answer after plumbing.');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a turn whose only work is a plumbing burst renders no Worked row', () => {
    fixtureMessages = plumbingTurn('user-plumbing-only', [
      {
        id: 'plumbing-only-show',
        type: 'tool',
        callID: 'call-plumbing-only-show',
        tool: 'show',
        state: {
          status: 'completed',
          input: { type: 'text', title: 'Plumbing Deliverable', content: 'body' },
          output: '',
          metadata: {},
        },
      },
      prune('plumbing-only-prune'),
      { id: 'plumbing-only-final', type: 'text', text: 'Synthetic answer from memory.' },
    ]);
    try {
      const markup = renderChat();
      expect(markup).not.toContain('>Worked');
      expect(markup).toContain('Plumbing Deliverable');
      expect(markup).toContain('Synthetic answer from memory.');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a settled turn with no work (a card and text) renders no Worked row', () => {
    fixtureMessages = plumbingTurn('user-no-work', [
      {
        id: 'no-work-show',
        type: 'tool',
        callID: 'call-no-work-show',
        tool: 'show',
        state: {
          status: 'completed',
          input: { type: 'text', title: 'Lone Deliverable', content: 'body' },
          output: '',
          metadata: {},
        },
      },
      { id: 'no-work-final', type: 'text', text: 'Synthetic note under the card.' },
    ]);
    try {
      const markup = renderChat();
      expect(markup).not.toContain('>Worked');
      // Nothing to fold: the plain list, no accordion wrapper.
      expect(markup).not.toContain('group/work');
      expect(markup).toContain('Lone Deliverable');
      expect(markup).toContain('Synthetic note under the card.');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a working turn streams every step as today, with no Worked row', () => {
    fixtureMessages = foldTurn('user-fixture');
    busy = true;
    try {
      const markup = renderChat();
      // Streaming text paints through ThrottledMarkdown, which is empty under
      // SSR, so the live view is pinned by its burst rows instead.
      expect(markup).toContain('group/burst');
      expect(markup).toContain('echo synthetic');
      expect(markup).toContain('echo again');
      expect(markup).toContain('Synthetic Deliverable');
      expect(markup).not.toContain('Worked for');
    } finally {
      busy = false;
      fixtureMessages = baseFixtureMessages;
    }
  });

  test('a system-notification-only turn renders the inline system indicator', () => {
    fixtureMessages = [
      {
        info: { id: 'user-goal', role: 'user', time: { created: 1 } },
        parts: [
          {
            id: 'goal-text',
            type: 'text',
            text: '<kortix_system type="goal-continue" source="runtime">[GOAL - ITERATION 2/5]</kortix_system>',
          },
        ],
      },
    ];
    try {
      const markup = renderChat();
      expect(markup).toContain('iteration 2/5');
      expect(markup).not.toContain('data-turn-pending');
    } finally {
      fixtureMessages = baseFixtureMessages;
    }
  });

  // Pin for the turn-outcome footer (KRTX-1622): the KRTX-355 session-chat
  // split moved the `TurnFooter` comment block but dropped its
  // `{!working && <TurnOutcomes …/>}` render, so the provider pipeline below
  // fed a context nothing read. Both cases render through the whole
  // SessionChat so the provider → anchor → footer path is the one under test.
  describe('turn-outcome footer', () => {
    test('a settled turn whose span contains this session’s change request renders its outcome card', () => {
      fixtureMessages = [
        userFixture('user-cr', 'open the synthetic change request'),
        {
          info: {
            id: 'assistant-cr',
            role: 'assistant',
            parentID: 'user-cr',
            agent: 'build',
            time: { created: 2000 },
          },
          parts: [],
        },
      ];
      const client = new QueryClient();
      seedSessionChangeRequests(client, [changeRequestFixture()]);
      try {
        const markup = renderChat(client);
        expect(markup).toContain('data-testid="turn-outcomes"');
        expect(markup).toContain('synthetic files reorder');
        expect(markup).toContain('Waiting for you');
      } finally {
        fixtureMessages = baseFixtureMessages;
      }
    });

    test('a turn still working renders no outcome card yet', () => {
      busy = true;
      const client = new QueryClient();
      seedSessionChangeRequests(client, [changeRequestFixture()]);
      try {
        // The change request postdates the only turn's start, so it anchors to
        // the working turn; the `!working` gate is what must hide it.
        expect(renderChat(client)).not.toContain('data-testid="turn-outcomes"');
      } finally {
        busy = false;
      }
    });
  });
});

// The unresolved-chip refusal (KRTX-1903) consumes `commandsResolved` — the bit
// that says the live command list has answered at least once. The composer
// cannot derive it from the `commands` array (that is `[]` both while the list
// loads and when it resolved empty), so this host wire must forward the RAW
// query state, from the same hook instance whose (filtered) list the composer
// consumes. A normalized `agentCommands || []` reads as resolved forever, and
// the refusal could never fire on this host.
describe('SessionChat command-list resolution wire', () => {
  const renderChat = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlTestProvider locale="en" messages={enMessages} onError={() => {}}>
          <TestUiHost params={ROUTE} viewerId="viewer-1">
            <SidebarProvider>
              <SessionChat
                sessionId="session-fixture"
                projectId="project-fixture"
                projectSessionId="project-session-fixture"
              />
            </SidebarProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );

  test('a never-resolved list reaches the composer as unresolved; a resolved one does not', () => {
    agentCommandsData = undefined; // loading: a fresh mount, or a reset the composer cannot see
    try {
      renderChat();
      expect(composerProps?.commandsResolved).toBe(false);
      agentCommandsData = []; // resolved, and the agent has no commands
      renderChat();
      expect(composerProps?.commandsResolved).toBe(true);
    } finally {
      agentCommandsData = [];
    }
  });

  test('the wire follows the agent-scoped instance, not the agent-less one beside it', () => {
    // Two `useRuntimeCommands` instances live in this component: the agent-less
    // one (another consumer's list) and the agent-scoped one the composer eats.
    // They share one cache entry today, so only a test that pulls them apart
    // can pin that the resolution bit rides the instance that feeds `commands`.
    agentCommandsData = undefined;
    runtimeCommandsData = [{ name: 'resolved-elsewhere' }];
    try {
      renderChat();
      expect(composerProps?.commandsResolved).toBe(false);
    } finally {
      agentCommandsData = [];
      runtimeCommandsData = [];
    }
  });
});

describe('SessionChat agent roster source', () => {
  // The sub-agent "View" modal mounts the chat with no projectId, only the
  // parent scope. Without a projectId the roster fell back to the runtime's
  // OpenCode `GET /agent`, which a pi box answers 404 (KRTX-2887).
  test('a sub-agent chat under a parent scope reads the project roster, not the runtime', () => {
    runtimeAgentsArgs = undefined;
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlTestProvider locale="en" messages={enMessages} onError={() => {}}>
          <TestUiHost params={ROUTE} viewerId="viewer-1">
            <SidebarProvider>
              <SessionChat
                sessionId="session-fixture"
                hideHeader
                readOnly
                initialScrollTop
                savedHistoryScope="project-fixture/project-session-fixture"
              />
            </SidebarProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
    // Assigned inside the mocked hook: TS cannot see that write from here.
    const args = runtimeAgentsArgs as { projectId?: string | null } | undefined;
    expect(args?.projectId).toBe('project-fixture');
  });
});

test('a model pick clears a stale provider failure from the mounted transcript', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const originalFetch = globalThis.fetch;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async () => {
    return Response.json({ turns: {}, models: [], providers: [], sessions: [], prompts: [], accountDefault: null, projectDefault: null, platformDefault: 'kortix/model-a', agentDefaults: {}, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
  fixtureMessages = [
    baseFixtureMessages[0],
    { info: { ...baseFixtureMessages[1].info, time: { created: 2, completed: 3 }, error: { name: 'APIError', data: { message: 'synthetic provider exhausted' } } }, parts: [] },
  ];
  persistedOutcome = { recent_failures: [{ message_id: 'user-fixture', ended_at: new Date(3).toISOString(), error: { name: 'Error', message: 'synthetic provider exhausted' } }] };
  const client = new QueryClient();
  const tree = <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="ses_runtime_fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  let mounted: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { mounted = create(tree); });
    expect(JSON.stringify(mounted?.toJSON())).toContain('synthetic provider exhausted');
    await act(async () => { composerProps?.onModelChange?.({ providerID: 'kortix', modelID: 'model-b' }); });
    expect(JSON.stringify(mounted?.toJSON())).not.toContain('synthetic provider exhausted');
  } finally {
    await act(async () => mounted?.unmount());
    client.clear();
    globalThis.fetch = originalFetch;
    fixtureMessages = baseFixtureMessages;
    persistedOutcome = {};
  }
});

test('the first prompt keeps its text when its answer lands before the text of its own message, with the preview store already cleared (KRTX-6064)', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const PROMPT = 'synthetic first prompt';
  const client = new QueryClient();
  const tree = () => <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="session-fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  const show = async (messages: typeof fixtureMessages) => {
    fixtureMessages = messages;
    await act(async () => { if (mounted) mounted.update(tree()); else mounted = create(tree()); });
  };
  let mounted: ReturnType<typeof create> | undefined;
  const bubbles = () => mounted?.root.findAll((node) => node.type === 'span' && node.props.children === PROMPT).length;
  const answer = { ...baseFixtureMessages[1], info: { ...baseFixtureMessages[1].info, time: { created: 2, completed: 3 } } };
  busy = true;
  try {
    useFirstPromptPreviewStore.getState().setFirstPromptPreview('project-session-fixture', PROMPT, []);
    await show([userFixture('user-fixture', PROMPT)]);
    expect(bubbles()).toBe(1);
    expect(useFirstPromptPreviewStore.getState().previewBySession).toEqual({});
    // The runtime's echo replaces the tab's copy without its text (no part, or a part still empty), and a finished answer is already there.
    for (const echo of [{ ...userFixture('user-fixture', PROMPT), parts: [] }, userFixture('user-fixture', '')]) {
      await show([echo, answer]);
      expect(JSON.stringify(mounted?.toJSON())).toContain('synthetic answer');
      expect(bubbles()).toBe(1);
    }
    // The text lands: still one bubble, the transcript's own.
    await show([userFixture('user-fixture', PROMPT), answer]);
    expect(bubbles()).toBe(1);
    // Once settled, an incomplete frame must not resurrect the preview copy.
    await show([{ ...userFixture('user-fixture', PROMPT), parts: [] }, answer]);
    expect(bubbles()).toBe(0);
  } finally {
    await act(async () => mounted?.unmount());
    client.clear();
    useFirstPromptPreviewStore.getState().clearFirstPromptPreview('project-session-fixture');
    busy = false;
    fixtureMessages = baseFixtureMessages;
  }
});

test('a starting session left and reopened shows its first prompt before the server answers, with the preview store cleared (KRTX-6064)', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { resetAllRegisteredPersistedStores } = await import('../../internal/stores/persisted-store-registry');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const PROMPT = 'synthetic prompt';
  // Ids of its own: the SDK shares a request in flight, and this server never answers them.
  const [PROJECT, SESSION] = ['project-reopened', 'session-reopened'];
  const V2 = { schema: 'kortix.session/2', v: 1 } as const;
  const at = '2020-01-01T00:00:00.000Z';
  const producer = { harness: 'fixture', harness_version: '0', adapter_version: '0' };
  // The running box's page: the stored log does not hold the prompt yet, so the device keeps no copy of it.
  const page: SessionLogPage = {
    session: { ...V2, session_id: SESSION }, generation: 1, thread_id: 'ses_runtime_fixture', has_more: false, source: 'box',
    threads: [{ ...V2, thread_id: 'ses_runtime_fixture', parent_thread_id: null, spawned_by: null, agent: null, title: null, created_at: at }],
    messages: [{
      ...V2, message_id: 'user-fixture', thread_id: 'ses_runtime_fixture', seq: 1, role: 'user', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null,
      finish: null, error: null, created_at: at, completed_at: null, producer, blocks: [{ id: 'text-fixture', type: 'text', text: PROMPT }],
    }],
  };
  const reply: SessionLogMessage = {
    ...V2, message_id: 'assistant-fixture', thread_id: 'ses_runtime_fixture', seq: 2, role: 'assistant', kind: 'turn', status: 'complete', in_context: true, reply_to: 'user-fixture', model: null,
    usage: null, finish: 'tool_calls', error: null, created_at: at, completed_at: at, producer, blocks: [],
  };
  // The box serves the reply, and the prompt with no text yet.
  const textless = (id: string): SessionLogPage => ({
    ...page,
    messages: [...page.messages.map((message) => ({ ...message, message_id: id, blocks: [] })), { ...reply, message_id: `reply-to-${id}`, reply_to: id, blocks: [{ id: 'reply-fixture', type: 'text', text: `reply to ${id}` }] }],
  });
  const originalFetch = globalThis.fetch;
  // What the server answers a read of the log with; null: it is silent, as in the first moments of a reopen.
  let served: SessionLogPage | null = page;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path.endsWith('/log') && served) return Response.json(served);
    return new Promise<Response>(() => {});
  }, { preconnect: originalFetch.preconnect });
  rootSdk.setSavedCopyStore(rootSdk.createSavedCopyStore({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, userId: 'viewer-1' }));
  function OpenSession() {
    const sessionState = realSdk.useSession(PROJECT, SESSION);
    return <SessionChat sessionId="ses_runtime_fixture" projectId={PROJECT} projectSessionId={SESSION} sessionState={sessionState} />;
  }
  const client = new QueryClient();
  let chat: ReturnType<typeof create> | undefined;
  const open = () => act(async () => { chat = create(<QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId={PROJECT}><SidebarProvider><OpenSession /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>); });
  const bubbles = () => chat?.root.findAll((node) => node.type === 'span' && node.props.children === PROMPT).length;
  busy = true;
  fixtureMessages = [];
  try {
    useFirstPromptPreviewStore.getState().setFirstPromptPreview(SESSION, PROMPT, []);
    await open();
    for (let i = 0; i < 50 && Object.keys(useFirstPromptPreviewStore.getState().previewBySession).length; i++) await act(async () => { await Bun.sleep(1); });
    // The transcript shows the prompt, so the boot shell's copy is gone.
    expect(useFirstPromptPreviewStore.getState().previewBySession).toEqual({});
    expect(bubbles()).toBe(1);
    const reopen = async (next: SessionLogPage | null) => {
      await act(async () => chat?.unmount());
      served = next;
      await open();
    };
    const reopenTextless = async (id: string) => {
      await reopen(textless(id));
      const replied = () => JSON.stringify(chat?.toJSON()).includes(`reply to ${id}`);
      for (let i = 0; i < 50 && !replied(); i++) await act(async () => { await Bun.sleep(1); });
      expect(replied()).toBe(true);
    };
    await reopen(null);
    expect(bubbles()).toBe(1);
    // The transcript itself has no text for the prompt: the tab still knows it, for that message only.
    await reopenTextless('user-fixture');
    expect(bubbles()).toBe(1);
    await reopenTextless('another-prompt');
    expect(bubbles()).toBe(0);
    await reopenTextless('user-fixture');
    expect(bubbles()).toBe(1);
    // The next person who signs in on this tab gets none of it.
    resetAllRegisteredPersistedStores();
    await reopenTextless('user-fixture');
    expect(bubbles()).toBe(0);
  } finally {
    await act(async () => chat?.unmount());
    rootSdk.setSavedCopyStore(null);
    useFirstPromptPreviewStore.getState().clearFirstPromptPreview(SESSION);
    client.clear();
    globalThis.fetch = originalFetch;
    busy = false;
    fixtureMessages = baseFixtureMessages;
  }
});

test('a running turn reopened before its sender is recorded holds the sender line; a finished turn with no recorded sender does not (KRTX-6064)', () => {
  messageAuthors = { authors: {}, initial_author: null };
  try {
    for (const running of [true, false]) {
      busy = running;
      renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><SidebarProvider><SessionChat sessionId="session-fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></TestUiHost></IntlTestProvider></QueryClientProvider>);
      expect(lastRowProps.get('user-fixture')?.showAuthor).toBe(running);
    }
  } finally {
    messageAuthors = undefined;
    busy = false;
  }
});

test('a message sent right after an agent pick waits for the switch: it is posted once the session runs the agent, and never after a refusal (KRTX-5912)', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const originalFetch = globalThis.fetch;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  let answer = Promise.withResolvers<Response>();
  let saved = 'kortix';
  let switches = 0;
  // A cache change renders before the next timer, as in react-dom. This renderer alone schedules the render as a task of its own.
  notifyManager.setNotifyFunction((notify) => { act(notify); });
  const until = async (ready: () => boolean) => {
    for (const deadline = Date.now() + 2_000; !ready() && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 2));
  };
  /** A send waits for a pick: the composer shows it as sending. */
  const sendWaits = () => until(() => composerProps?.isSending === true);
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === 'PUT') { switches += 1; return answer.promise; }
    return Response.json({ turns: {}, models: [], providers: [], sessions: [], prompts: [], agent_name: saved, accountDefault: null, projectDefault: null, platformDefault: 'kortix/generic-model', agentDefaults: { review: 'review-model' }, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
  runtimeProviders = { data: { all: [{ id: 'kortix', name: 'Kortix', models: { 'generic-model': { id: 'generic-model', name: 'A' }, 'review-model': { id: 'review-model', name: 'B' } } }], connected: ['kortix'], default: {} }, isLoading: false };
  const posted: CreateSessionPromptInput[] = [];
  enqueuePrompt = async (input) => { posted.push(input); return { state: 'queued' }; };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (sessionState?: UseSessionResult) => <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="ses_runtime_fixture" projectId="project-fixture" projectSessionId="project-session-fixture" sessionState={sessionState} /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  let mounted: ReturnType<typeof create> | undefined;
  const { useChatSendStore } = await import('../../internal/stores/chat-send-store');
  const composerSend = (text: string): unknown => composerProps?.onSend?.(text, []);
  // The Changes panel, Files, "Save as workflow": every other sender of this thread.
  const panelSend = (text: string): unknown => useChatSendStore.getState().sendToSession('ses_runtime_fixture', text);
  const pickAndSend = async (text: string, send = composerSend) => {
    let outcome = 'waits';
    await act(async () => {
      composerProps?.onAgentChange?.('build');
      void Promise.resolve(send(text)).then(() => { outcome = 'sent'; }, () => { outcome = 'kept'; });
    });
    await sendWaits();
    expect(outcome).toBe('waits');
    // A `/` command stays in the composer meanwhile: it is not dispatched.
    let dispatched: unknown;
    await act(async () => { dispatched = composerProps?.onCommand?.({ name: 'review', template: '', hints: [] }, ''); });
    expect(dispatched).toBe(false);
    return async (response: Response) => {
      answer.resolve(response);
      await until(() => outcome !== 'waits');
      answer = Promise.withResolvers<Response>();
      return outcome;
    };
  };
  try {
    await act(async () => { mounted = create(tree()); });
    const refused = await pickAndSend('not for the old agent');
    expect(await refused(Response.json({ error: 'This session is working.', code: 'SESSION_BUSY' }, { status: 409 }))).toBe('kept');
    expect(posted).toEqual([]);
    const accepted = await pickAndSend('for the picked agent');
    expect(posted).toEqual([]);
    expect(await accepted(Response.json({ agent_name: 'build', previous_agent: 'kortix', applied_live: true }))).toBe('sent');
    expect(posted).toHaveLength(1);
    const panel = await pickAndSend('from a side panel', panelSend);
    expect(posted).toHaveLength(1);
    expect(await panel(Response.json({ agent_name: 'build', previous_agent: 'build', applied_live: true }))).toBe('sent');
    expect(posted).toHaveLength(2);

    // A second pick made while the message waits for the first: it waits for both.
    const first = answer;
    let last = 'waits';
    await act(async () => {
      composerProps?.onAgentChange?.('build');
      void Promise.resolve(composerSend('not while a pick runs')).then(() => { last = 'sent'; }, () => { last = 'kept'; });
    });
    await sendWaits();
    await act(async () => { composerProps?.onAgentChange?.('review'); });
    answer = Promise.withResolvers<Response>();
    const beforeSecond = switches;
    first.resolve(Response.json({ agent_name: 'build', previous_agent: 'build', applied_live: true }));
    await until(() => switches > beforeSecond);
    expect(last).toBe('waits');
    answer.resolve(Response.json({ error: 'This session is working.', code: 'SESSION_BUSY' }, { status: 409 }));
    await until(() => last !== 'waits');
    expect(last).toBe('kept');
    expect(posted).toHaveLength(2);

    // A pick made while a sent message's upload runs: the message carries the picked agent's model.
    const upload = Promise.withResolvers<[]>();
    const noop = () => {};
    let uploading = false;
    const whenReady = () => { uploading = true; return upload.promise; };
    answer = Promise.withResolvers<Response>();
    await act(async () => { void composerProps?.onSend?.('with a file', [], undefined, { submittedIds: ['upload-1'], readyAtSend: false, whenReady, retry: noop, resubmit: noop, release: noop }); });
    await until(() => uploading);
    await act(async () => {
      composerProps?.onAgentChange?.('review');
      upload.resolve([]);
    });
    expect(posted).toHaveLength(2);
    saved = 'review';
    answer.resolve(Response.json({ agent_name: 'review', previous_agent: 'build', applied_live: true }));
    await until(() => posted.length > 2);
    expect(posted.map((input) => input.overrides?.model)).toEqual(['generic-model', 'generic-model', 'review-model'].map((modelID) => ({ providerID: 'kortix', modelID })));

    // An inline edit is pending from Send on, also while it waits for a pick: no second Send, no Cancel. A refusal gives the editor back.
    const rewinds: string[] = [];
    let onRewind = () => {};
    const beforeEdit = switches;
    const editable = { rewind: async (id: string) => { rewinds.push(id); onRewind(); }, status: { type: 'idle' }, permissions: [], questions: [] } as unknown as UseSessionResult;
    logThread = rootSdk.sessionLogOfV1Rows('ses_runtime_fixture', 'ses_runtime_fixture', baseFixtureMessages as never).threads[0] ?? null;
    await act(async () => { mounted?.update(tree(editable)); });
    answer = Promise.withResolvers<Response>();
    await act(async () => {
      composerProps?.onAgentChange?.('build');
      lastRowProps.get('user-fixture')?.onEditSend?.('user-fixture', 'edited', []);
    });
    await until(() => lastRowProps.get('user-fixture')?.editPending === true);
    expect(lastRowProps.get('user-fixture')?.editPending).toBe(true);
    await sendWaits();
    answer.resolve(Response.json({ error: 'This session is working.', code: 'SESSION_BUSY' }, { status: 409 }));
    await until(() => lastRowProps.get('user-fixture')?.editPending === false);
    expect(lastRowProps.get('user-fixture')?.editPending).toBe(false);
    expect(rewinds).toEqual([]);
    expect(posted).toHaveLength(3);

    // A pick refused after the rewind does not drop the edited text: it runs the agent the session keeps.
    answer = Promise.withResolvers<Response>();
    onRewind = () => { composerProps?.onAgentChange?.('build'); };
    await act(async () => { lastRowProps.get('user-fixture')?.onEditSend?.('user-fixture', 'edited', []); });
    await until(() => switches > beforeEdit + 1);
    answer.resolve(Response.json({ error: 'This session is working.', code: 'SESSION_BUSY' }, { status: 409 }));
    await until(() => posted.length > 3);
    expect(rewinds).toEqual(['user-fixture']);
    expect(posted.at(-1)?.parts).toEqual([{ type: 'text', text: 'edited' }]);
    await until(() => lastRowProps.get('user-fixture')?.editPending === false);

    // The thread leaves the screen during the wait: the message names no model of the old agent.
    answer = Promise.withResolvers<Response>();
    await act(async () => {
      composerProps?.onAgentChange?.('build');
      void composerSend('sent before leaving the thread');
    });
    await sendWaits();
    await act(async () => mounted?.unmount());
    answer.resolve(Response.json({ agent_name: 'build', previous_agent: 'review', applied_live: true }));
    await until(() => posted.length > 4);
    expect(posted.at(-1)?.parts).toEqual([{ type: 'text', text: 'sent before leaving the thread' }]);
    expect(posted.at(-1)?.overrides?.model).toBeUndefined();

    // No switch: a session row that loads after Send is not one. The message keeps the model it was sent with.
    await act(async () => { mounted = create(tree()); });
    await until(() => composerProps?.selectedAgent === 'review');
    const rowKey = realSdk.qk.project.session('project-fixture', 'project-session-fixture');
    client.removeQueries({ queryKey: rowKey });
    const slow = Promise.withResolvers<[]>();
    uploading = false;
    await act(async () => { void composerProps?.onSend?.('no switch', [], undefined, { submittedIds: ['upload-2'], readyAtSend: false, whenReady: () => { uploading = true; return slow.promise; }, retry: noop, resubmit: noop, release: noop }); });
    await until(() => uploading);
    await act(async () => mounted?.unmount());
    client.setQueryData(rowKey, { agent_name: 'review' });
    slow.resolve([]);
    await until(() => posted.length > 5);
    expect(posted.at(-1)?.overrides?.model).toEqual({ providerID: 'kortix', modelID: 'review-model' });

    // A model picked for the session is not the old agent's: the message still carries it.
    await act(async () => { mounted = create(tree()); });
    answer = Promise.withResolvers<Response>();
    await act(async () => {
      composerProps?.onModelChange?.({ providerID: 'kortix', modelID: 'review-model' });
      composerProps?.onAgentChange?.('build');
    });
    await act(async () => { void composerSend('picked a model, then left the thread'); });
    await sendWaits();
    await act(async () => mounted?.unmount());
    answer.resolve(Response.json({ agent_name: 'build', previous_agent: 'review', applied_live: true }));
    await until(() => posted.length > 6);
    expect(posted.at(-1)?.overrides?.model).toEqual({ providerID: 'kortix', modelID: 'review-model' });
  } finally {
    runtimeProviders = { data: [], isLoading: false };
    logThread = null;
    notifyManager.setNotifyFunction((notify) => { notify(); });
    await act(async () => mounted?.unmount());
    enqueuePrompt = async () => undefined;
    client.clear();
    globalThis.fetch = originalFetch;
  }
});

// The picker answers the click, not the API: a pick during a running turn writes
// nothing and sends nothing. The next send carries the last pick.
test('a model pick on a running turn makes no request and rides the next send', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const originalFetch = globalThis.fetch;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  const writes: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === 'PUT') {
      writes.push(new URL(request.url).pathname);
      return new Promise<Response>(() => {});
    }
    return Response.json({ turns: {}, models: [], providers: [], sessions: [], prompts: [], accountDefault: null, projectDefault: null, platformDefault: 'kortix/model-a', agentDefaults: {}, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
  const originalProviders = runtimeProviders;
  runtimeProviders = { isLoading: false, data: {
    all: [{ id: 'kortix', name: 'Kortix', source: 'custom', env: [], options: {}, models: Object.fromEntries(['model-a', 'model-b'].map((id) => [id, { id, name: id, providerID: 'kortix' }])) }],
    connected: ['kortix'], default: { kortix: 'model-a' },
  } };
  const sent: CreateSessionPromptInput[] = [];
  enqueuePrompt = async (input) => { sent.push(input); return { state: 'pending' }; };
  busy = true;
  const client = new QueryClient();
  const tree = <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="ses_runtime_fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  let mounted: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { mounted = create(tree); });
    for (const modelID of ['model-b', 'model-a', 'model-b']) {
      act(() => { composerProps?.onModelChange?.({ providerID: 'kortix', modelID }); });
      expect(composerProps?.selectedModel).toEqual({ providerID: 'kortix', modelID });
    }
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(writes).toEqual([]);
    expect(sent).toEqual([]);
    await act(async () => { await composerProps?.onSend?.('synthetic next prompt', []); });
    expect(sent.map((input) => input.overrides?.model)).toEqual([{ providerID: 'kortix', modelID: 'model-b' }]);
    expect(writes).toEqual([]);
  } finally {
    await act(async () => mounted?.unmount());
    client.clear();
    globalThis.fetch = originalFetch;
    runtimeProviders = originalProviders;
    enqueuePrompt = async () => undefined;
    busy = false;
  }
});

// Side panels and the command palette send through the sender SessionChat
// registers (`useChatSendStore.sendToSession`). A running turn is steered from
// above the composer, as a composer send is; an idle session paints the send
// in the transcript (KRTX-5388).
test.each([
  // Callers address the sender by the runtime id or the durable id.
  { state: 'busy', id: 'ses_runtime_fixture', working: true, expected: { placement: 'composer', delivery: 'steer' } },
  { state: 'idle', id: 'project-session-fixture', working: false, expected: { placement: 'transcript' } },
])('a registered-sender send into a $state session enqueues its composer delivery', async ({ id, working, expected }) => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  const { useChatSendStore } = await import('../../internal/stores/chat-send-store');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const sent: CreateSessionPromptInput[] = [];
  enqueuePrompt = async (input) => { sent.push(input); return { state: 'pending' }; };
  busy = working;
  const client = new QueryClient();
  const tree = <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="ses_runtime_fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  let mounted: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { mounted = create(tree); });
    await act(async () => {
      expect(await useChatSendStore.getState().sendToSession(id, 'synthetic panel ask')).toBe('sent');
    });
    expect(sent).toHaveLength(1);
    expect({ placement: sent[0]?.placement, delivery: sent[0]?.delivery }).toEqual({ delivery: undefined, ...expected });
  } finally {
    await act(async () => mounted?.unmount());
    enqueuePrompt = async () => undefined;
    busy = false;
    client.clear();
  }
});

/**
 * Mounts the chat the way a navigation does, inside a transition, and reads what its
 * first commit shows (what the reader sees after the click) and the settled DOM after.
 * `commits` is the turns in the DOM at each commit that changed them. With `turnHeight`, every
 * element is a 900px view over content that tall per turn, else nothing overflows.
 */
async function mountLikeANavigation(messages: unknown[], { turnHeight = 0, searchParams = '' } = {}) {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  // happy-dom lays nothing out: the observers the transcript mounts see no change.
  class Unobserved {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  for (const name of ['ResizeObserver', 'IntersectionObserver']) {
    Object.defineProperty(globalThis, name, { value: Unobserved, configurable: true, writable: true });
  }
  const { act, Profiler, startTransition, useLayoutEffect } = await import('react');
  const { createRoot } = await import('react-dom/client');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixtureMessages = messages;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const turnsInDom = () => host.querySelectorAll('[data-turn-id]').length;
  // happy-dom windows share one prototype: the finally below takes the sizes off again.
  const sizes = { clientHeight: () => 900, scrollHeight: () => Math.max(900, turnsInDom() * turnHeight) };
  if (turnHeight) {
    for (const [name, get] of Object.entries(sizes)) Object.defineProperty(browser.HTMLDivElement.prototype, name, { get, configurable: true });
  }
  const commits: number[] = [];
  const first = { turns: -1, text: '' };
  function FirstCommit() {
    useLayoutEffect(() => {
      first.turns = turnsInDom();
      first.text = host.textContent ?? '';
    }, []);
    return null;
  }
  const client = new QueryClient();
  const root = createRoot(host);
  try {
    await act(async () => {
      startTransition(() => {
        root.render(
          <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1" searchParams={searchParams}><SidebarProvider>
            <Profiler id="chat" onRender={() => { if (commits.at(-1) !== turnsInDom()) commits.push(turnsInDom()); }}>
              <SessionChat sessionId="session-fixture" projectId="project-fixture" projectSessionId="project-session-fixture" />
            </Profiler>
            <FirstCommit />
          </SidebarProvider></TestUiHost></IntlTestProvider></QueryClientProvider>,
        );
      });
    });
    return { first, commits, after: { turns: turnsInDom(), text: host.textContent ?? '', html: host.innerHTML } };
  } finally {
    await act(async () => root.unmount());
    if (turnHeight) for (const name of Object.keys(sizes)) Reflect.deleteProperty(browser.HTMLDivElement.prototype, name);
    host.remove();
    fixtureMessages = baseFixtureMessages;
    client.clear();
  }
}

const exchange = (id: string, at: number, question: string, answer: string, synthetic = false) => [
  { info: { id, role: 'user', time: { created: at } }, parts: [{ id: `${id}-text`, type: 'text', text: question, ...(synthetic ? { synthetic } : {}) }] },
  {
    info: { id: `${id}-a`, role: 'assistant', parentID: id, agent: 'build', time: { created: at + 1, completed: at + 2 } },
    parts: [{ id: `${id}-a-text`, type: 'text', text: answer }],
  },
];

test('a locally sent first prompt keeps one Starting row until visible activity', async () => {
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  const id = 'project-session-fixture';
  busy = true;
  try {
    setFirstPromptPreview(id, 'synthetic first prompt', []);
    const boot = await mountLikeANavigation([]);
    expect(boot.first.text).toContain('Starting…');
    expect(boot.after.text.match(/Starting…/g)).toHaveLength(1);
    for (const [parts, label] of [
      [[], 'Starting…'],
      [[OPEN_THOUGHT], 'Thinking'],
      [baseFixtureMessages[1].parts, 'synthetic answer'],
    ] as const) {
      setFirstPromptPreview(id, 'synthetic prompt', []);
      const { first } = await mountLikeANavigation([
        baseFixtureMessages[0],
        { ...baseFixtureMessages[1], parts },
      ]);
      expect(first.text).toContain(label);
      expect(first.text.match(/Starting…/g)?.length ?? 0).toBe(label === 'Starting…' ? 1 : 0);
      // One status at a time: the confirmed turn's Working row waits for Starting to end.
      if (label === 'Starting…') expect(first.text).not.toContain('Working');
      if (label !== 'Thinking') expect(first.text).not.toContain('Thinking');
    }
  } finally {
    busy = false;
    clearFirstPromptPreview(id);
  }
  const reopened = await mountLikeANavigation(baseFixtureMessages);
  expect(reopened.first.text).not.toContain('Starting…');
  expect(reopened.first.text).not.toContain('Thinking');
});

// Also before delivery names a prompt, when both prompts still wait in the inbox.
test('a follow-up queued behind the starting first prompt leaves Starting under the first prompt', async () => {
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  const id = 'project-session-fixture';
  busy = true;
  try {
    for (const named of ['user-fixture', null]) {
      setFirstPromptPreview(id, 'synthetic prompt', []);
      realSdk.useSessionWorkingStore.getState().noteSendReceipt(id, { messageId: 'user-follow-up', atMs: Date.now() });
      workingTurnId = named;
      pendingDelivery = named === null;
      const held = { text: '', placement: 'transcript', attempts: 0, last_error: null, created_at: '', available_at: '' } as const;
      inboxPrompts = named ? [] : [
        { ...held, prompt_id: 'first', client_message_id: `pending:${id}`, message_id: 'user-fixture', state: 'queued', reason: null },
        { ...held, prompt_id: 'follow-up', client_message_id: 'follow-up', message_id: 'user-follow-up', state: 'waiting', reason: 'turn_active' },
      ];
      const { after } = await mountLikeANavigation([baseFixtureMessages[0], userFixture('user-follow-up', 'synthetic follow-up')]);
      expect(after.text.match(/Starting…|synthetic follow-up/g)).toEqual(['Starting…', 'synthetic follow-up']);
    }
  } finally {
    busy = false;
    pendingDelivery = false;
    inboxPrompts = [];
    workingTurnId = 'user-fixture';
    clearFirstPromptPreview(id);
    realSdk.useSessionWorkingStore.getState().clearSession(id);
  }
});

/** One mounted chat that a test re-renders after it changes the fixtures. */
async function chatHarness() {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const { act, create } = await import('react-test-renderer');
  const runtimeId = 'ses_runtime_fixture';
  const projectSessionId = 'project-session-fixture';
  const client = new QueryClient();
  const tree = () => <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId={runtimeId} projectId="project-fixture" projectSessionId={projectSessionId} /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  const mounted = create(<></>);
  const render = () => act(async () => mounted.update(tree()));
  await render();
  return {
    act, runtimeId, projectSessionId, render,
    text: () => JSON.stringify(mounted.toJSON()),
    root: mounted.root,
    unmount: async () => {
      await act(async () => mounted.unmount());
      client.clear();
      realSdk.useSessionWorkingStore.getState().clearSession(projectSessionId);
    },
  };
}

// The inbox still holds a follow-up: Stop parks it, so the queue is not empty while the session is idle.
test.each([
  ['warm send', 'on another device'],
  ['first prompt', 'on another device'],
  // Right after a send its own receipt still reads working, so only the server's word says the turn ended.
  ['warm send', 'right away on another device'],
  ['first prompt', 'right away on another device'],
  // Stop parks the prompt first. The runtime can already have it, so its row leaves the inbox before the turn ends.
  ['warm send', 'before the runtime took it'],
  ['first prompt', 'before the runtime took it'],
  ['first prompt', 'here'],
])('a %s stopped %s before a reply does not show Starting again', async (kind, where) => {
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  const first = kind === 'first prompt';
  if (first) setFirstPromptPreview('project-session-fixture', 'synthetic prompt', []);
  busy = first;
  fixtureMessages = first ? [baseFixtureMessages[0]] : baseFixtureMessages;
  let sentId = 'user-fixture';
  enqueuePrompt = async (send) => {
    sentId = send.messageId;
    busy = true;
    return { state: 'queued', message_id: send.messageId };
  };
  workingTurnId = null;
  const followUp: SessionPrompt = {
    prompt_id: 'follow-up', client_message_id: 'follow-up', message_id: 'user-follow-up', text: 'synthetic follow-up',
    placement: 'transcript', state: 'waiting', reason: 'held', attempts: 0, last_error: null, created_at: '', available_at: '',
  };
  const chat = await chatHarness();
  try {
    if (!first) {
      await chat.act(async () => { await composerProps?.onSend?.('synthetic prompt'); });
      const sent = userFixture(sentId, 'synthetic prompt');
      fixtureMessages = [...baseFixtureMessages, { ...sent, info: { ...sent.info, time: { created: 3 } } }];
      await chat.render();
    }
    expect(chat.text().match(/Starting…/g)).toHaveLength(1);
    inboxPrompts = [followUp];
    const store = realSdk.useSessionWorkingStore.getState();
    // A Stop here counts at once, also while the projection still reads working.
    if (where === 'here') await chat.act(async () => store.noteAbortReceipt(chat.projectSessionId, Date.now()));
    else if (where === 'on another device') busy = false;
    else if (where === 'before the runtime took it') {
      inboxPrompts = [{ ...followUp, prompt_id: 'sent', client_message_id: first ? 'pending:project-session-fixture' : 'sent', message_id: sentId, text: 'synthetic prompt' }];
    }
    else persistedOutcome = { last_ended: { turn_token: 'stopped', message_id: sentId, end_reason: 'completed', ended_at: null } };
    await chat.render();
    expect(chat.text()).not.toContain('Starting…');
    persistedOutcome = {};
    // The follow-up is released: the session works again, on that prompt.
    inboxPrompts = [{ ...followUp, state: 'queued', reason: null }];
    if (where === 'here') await chat.act(async () => store.noteSendReceipt(chat.projectSessionId, { messageId: 'user-follow-up', atMs: Date.now() }));
    busy = true;
    await chat.render();
    expect(chat.text()).toContain('synthetic follow-up');
    expect(chat.text()).not.toContain('Starting…');
  } finally {
    await chat.unmount();
    clearFirstPromptPreview('project-session-fixture');
    enqueuePrompt = async () => undefined;
    fixtureMessages = baseFixtureMessages;
    persistedOutcome = {};
    inboxPrompts = [];
    busy = false;
    workingTurnId = 'user-fixture';
  }
});

test('a first prompt that was stopped before the chat mounts does not show Starting with the next turn', async () => {
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  setFirstPromptPreview('project-session-fixture', 'synthetic prompt', []);
  fixtureMessages = [baseFixtureMessages[0]];
  persistedOutcome = { last_ended: { turn_token: 'stopped', message_id: 'user-fixture', end_reason: 'completed', ended_at: null } };
  const followUp: SessionPrompt = {
    prompt_id: 'follow-up', client_message_id: 'follow-up', message_id: 'user-follow-up', text: 'synthetic follow-up',
    placement: 'transcript', state: 'waiting', reason: 'held', attempts: 0, last_error: null, created_at: '', available_at: '',
  };
  inboxPrompts = [followUp];
  workingTurnId = null;
  const chat = await chatHarness();
  try {
    expect(chat.text()).not.toContain('Starting…');
    inboxPrompts = [{ ...followUp, state: 'queued', reason: null }];
    busy = true;
    await chat.render();
    expect(chat.text()).toContain('synthetic follow-up');
    expect(chat.text()).not.toContain('Starting…');
  } finally {
    await chat.unmount();
    clearFirstPromptPreview('project-session-fixture');
    fixtureMessages = baseFixtureMessages;
    persistedOutcome = {};
    inboxPrompts = [];
    busy = false;
    workingTurnId = 'user-fixture';
  }
});

// A delivery that never ran ends its turn too, and the server sends the same prompt again. A reading can also miss work during a slow boot.
test.each([
  ['warm send', 'its delivery ends without a run'],
  ['warm send', 'one reading says idle'],
  ['first prompt', 'its delivery ends without a run'],
  ['first prompt', 'one reading says idle'],
  ['warm send', 'a Retry of its failed row'],
  ['first prompt', 'a Retry of its failed row'],
])('a %s that still waits in the inbox keeps Starting after %s', async (kind, gap) => {
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  const first = kind === 'first prompt';
  if (first) setFirstPromptPreview('project-session-fixture', 'synthetic prompt', []);
  busy = first;
  let sentId = 'user-fixture';
  enqueuePrompt = async (send) => {
    sentId = send.messageId;
    busy = true;
    return { state: 'queued', message_id: send.messageId };
  };
  const chat = await chatHarness();
  const labels = async () => {
    await chat.render();
    return chat.text().match(/Starting…/g)?.length ?? 0;
  };
  try {
    if (!first) await chat.act(async () => { await composerProps?.onSend?.('synthetic prompt'); });
    const sent = userFixture(sentId, 'synthetic prompt');
    fixtureMessages = first ? [sent] : [...baseFixtureMessages, { ...sent, info: { ...sent.info, time: { created: 3 } } }];
    const row: SessionPrompt = {
      prompt_id: 'sent', client_message_id: first ? 'pending:project-session-fixture' : 'sent', message_id: sentId, text: 'synthetic prompt',
      placement: 'transcript', state: 'delivering', reason: 'forwarded', attempts: 0, last_error: null, created_at: '', available_at: '',
    };
    inboxPrompts = [row];
    expect(await labels()).toBe(1);
    // The end of the turn can arrive before the prompt is back in the inbox.
    if (gap !== 'its delivery ends without a run') {
      busy = false;
      if (gap === 'a Retry of its failed row') inboxPrompts = [{ ...row, state: 'failed', reason: null }];
    } else {
      inboxPrompts = [];
      persistedOutcome = { last_ended: { turn_token: 'abandoned', message_id: sentId, end_reason: 'abandoned', ended_at: null } };
    }
    if (gap === 'a Retry of its failed row') expect(await labels()).toBe(0);
    else await labels();
    inboxPrompts = [{ ...row, state: 'queued', reason: null }];
    busy = true;
    expect(await labels()).toBe(1);
  } finally {
    await chat.unmount();
    clearFirstPromptPreview('project-session-fixture');
    enqueuePrompt = async () => undefined;
    fixtureMessages = baseFixtureMessages;
    persistedOutcome = {};
    inboxPrompts = [];
    busy = false;
  }
});

test('a Retry shows Starting again under the id of the send that failed', async () => {
  const { useHeldSendFailureStore } = await import('../composer/stores/session-composer-handoff-store');
  const post = Promise.withResolvers<never>();
  const ids: string[] = [];
  const noop = () => {};
  enqueuePrompt = async (send) => {
    ids.push(send.messageId);
    return ids.length === 1 ? post.promise : { state: 'queued', message_id: send.messageId };
  };
  const chat = await chatHarness();
  const paint = async (id: string, works: boolean) => {
    const sent = userFixture(id, 'synthetic upload');
    fixtureMessages = [...baseFixtureMessages, { ...sent, info: { ...sent.info, time: { created: 3 } } }];
    busy = works;
    await chat.render();
    return chat.text().match(/Starting…/g)?.length ?? 0;
  };
  try {
    let sending: unknown;
    await chat.act(async () => { sending = composerProps?.onSend?.('synthetic upload', [], undefined, { submittedIds: ['upload-1'], readyAtSend: false, whenReady: async () => [], retry: noop, resubmit: noop, release: noop }); });
    const [id = ''] = ids;
    expect(await paint(id, true)).toBe(1);
    await chat.act(async () => { post.reject(new Error('synthetic refusal')); await sending; });
    expect(useHeldSendFailureStore.getState().failuresBySession[chat.runtimeId]?.[id]).toBeDefined();
    expect(await paint(id, false)).toBe(0);
    await chat.act(async () => { chat.root.find((node: { props: { uploadStatus?: { onRetry?: unknown } } }) => !!node.props.uploadStatus?.onRetry).props.uploadStatus.onRetry(); });
    expect(await paint(id, true)).toBe(1);
    expect(ids).toEqual([id, id]);
  } finally {
    await chat.unmount();
    enqueuePrompt = async () => undefined;
    fixtureMessages = baseFixtureMessages;
    busy = false;
  }
});

test('a warm idle send acknowledges only its own prompt, then drops the label when it waits or stops', async () => {
  const workingStore = realSdk.useSessionWorkingStore.getState();
  let input: CreateSessionPromptInput | undefined;
  enqueuePrompt = async (send) => {
    input = send;
    busy = true;
    return { state: 'queued', message_id: send.messageId };
  };
  const { act, runtimeId, projectSessionId, render, text, unmount } = await chatHarness();
  try {
    expect(text()).not.toContain('Starting…');
    await act(async () => { await composerProps?.onSend?.('synthetic warm prompt'); });
    if (!input) throw new Error('The composer did not send the prompt');
    const row: SessionPrompt = {
      prompt_id: 'warm-fixture', client_message_id: input.clientMessageId,
      message_id: input.messageId, text: 'synthetic warm prompt', placement: 'transcript',
      state: 'queued', reason: null, attempts: 0, last_error: null,
      created_at: '', available_at: '',
    };
    fixtureMessages = [...baseFixtureMessages, userFixture(input.messageId, row.text)];
    inboxPrompts = [row];
    await render();
    expect(text()).toContain('synthetic warm prompt');
    expect(text().match(/Starting…/g)).toHaveLength(1);
    expect(text()).not.toContain('Thinking');
    for (const change of [{ state: 'waiting', reason: 'turn_active' }, { state: 'failed', reason: null }] as const) {
      inboxPrompts = [{ ...row, ...change }];
      await render();
      expect(text()).not.toContain('Starting…');
    }
    // Handed to the runtime, but its turn is not open yet: still getting ready.
    inboxPrompts = [{ ...row, state: 'delivering', reason: 'forwarded' }];
    await render();
    expect(text().match(/Starting…/g)).toHaveLength(1);
    // A follow-up queued behind it takes the newest send receipt, not the acknowledgment (or a second one).
    inboxPrompts = [row];
    await render();
    await act(async () => { await composerProps?.onSend?.('synthetic follow-up'); });
    const followUp = input;
    expect(followUp.messageId).not.toBe(row.message_id);
    expect(realSdk.useSessionWorkingStore.getState().receipts[projectSessionId]?.messageId).toBe(followUp.messageId);
    const waiting = [row, { ...row, prompt_id: 'follow-up-fixture', client_message_id: followUp.clientMessageId, message_id: followUp.messageId, text: 'synthetic follow-up', state: 'waiting' as const, reason: 'turn_active' as const }];
    const at = <T extends { info: { time: object } }>(created: number, message: T) => ({ ...message, info: { ...message.info, time: { created } } });
    const [ownSend, followUpSend] = [at(3, userFixture(row.message_id, row.text)), at(5, userFixture(followUp.messageId, 'synthetic follow-up'))];
    const withFollowUp = [...baseFixtureMessages, ownSend, followUpSend];
    const replyTo = (id: string, created: number) => at(created, { ...baseFixtureMessages[1], info: { ...baseFixtureMessages[1].info, id: `${id}_reply`, parentID: id } });
    const starting = async (messages: typeof fixtureMessages, prompts: SessionPrompt[] = []) => {
      inboxPrompts = prompts;
      fixtureMessages = messages;
      await render();
      expect(text()).toContain('synthetic follow-up');
      return text().match(/Starting…|synthetic follow-up/g)?.slice(0, 2).join(' > ');
    };
    expect(await starting(withFollowUp, waiting)).toBe('Starting… > synthetic follow-up');
    // Its own answer, or one under the follow-up that joined the run, ends it, also while the projection names no prompt.
    workingTurnId = null;
    expect(await starting(withFollowUp, waiting)).toBe('Starting… > synthetic follow-up');
    expect(await starting([...baseFixtureMessages, ownSend, replyTo(row.message_id, 4), followUpSend])).toBe('synthetic follow-up > synthetic follow-up');
    expect(await starting([...withFollowUp, replyTo(followUp.messageId, 6)])).toBe('synthetic follow-up > synthetic follow-up');
    expect(await starting(withFollowUp, waiting)).toBe('Starting… > synthetic follow-up');
    // Stop ends it for good: the next queued send releases the stop, not the label.
    await act(async () => {
      workingStore.noteAbortReceipt(projectSessionId, Date.now());
      await composerProps?.onStop?.();
    });
    expect(text()).not.toContain('Starting…');
    await act(async () => { await composerProps?.onSend?.('synthetic send after stop'); });
    expect(realSdk.useSessionWorkingStore.getState().aborts[projectSessionId]).toBeUndefined();
    expect(await starting(withFollowUp, waiting)).toBe('synthetic follow-up > synthetic follow-up');
    // A failed send ends it too: a Retry that waits behind a running turn is not getting ready.
    const { useHeldSendFailureStore } = await import('../composer/stores/session-composer-handoff-store');
    const noop = () => {};
    busy = false;
    inboxPrompts = [];
    await render();
    await act(async () => { await composerProps?.onSend?.('synthetic upload', [], undefined, { submittedIds: ['upload-1'], readyAtSend: false, whenReady: () => Promise.reject(new Error('synthetic upload failure')), retry: noop, resubmit: noop, release: noop }); });
    const [failedId] = Object.keys(useHeldSendFailureStore.getState().failuresBySession[runtimeId] ?? {});
    if (!failedId) throw new Error('The upload failure did not mark the send');
    useHeldSendFailureStore.getState().clearHeldSendFailure(runtimeId, failedId);
    busy = true;
    fixtureMessages = [...baseFixtureMessages, at(7, userFixture(failedId, 'synthetic upload'))];
    await render();
    expect(text()).toContain('synthetic upload');
    expect(text()).not.toContain('Starting…');
  } finally {
    await unmount();
    enqueuePrompt = async () => undefined;
    fixtureMessages = baseFixtureMessages;
    inboxPrompts = [];
    busy = false;
    workingTurnId = 'user-fixture';
  }
});

test('the stand-in for the first prompt keeps the gap the real bubble has over its turn (KRTX-6060)', async () => {
  // The echo of a first prompt lands before its text: the stand-in bubble sits over a turn that
  // already thinks. Without the turn's own gap the thinking row moved 9px when the text landed.
  const { useFirstPromptPreviewStore } = await import('../composer/stores/session-composer-handoff-store');
  const { setFirstPromptPreview, clearFirstPromptPreview } = useFirstPromptPreviewStore.getState();
  setFirstPromptPreview('project-session-fixture', 'synthetic first prompt', []);
  busy = true;
  const standIn = (html: string) => /<div data-turn-id="optimistic" class="([^"]*)"/.exec(html)?.[1]?.split(' ') ?? [];
  try {
    const alone = await mountLikeANavigation([]);
    expect(standIn(alone.after.html)).toContain('mt-0');
    expect(standIn(alone.after.html)).not.toContain('mb-2.5');
    const { after } = await mountLikeANavigation([
      { ...baseFixtureMessages[0], parts: [] },
      { ...baseFixtureMessages[1], parts: [OPEN_THOUGHT] },
    ]);
    expect(after.text).toContain('Thinking');
    expect(standIn(after.html)).toContain('mb-2.5');
    // The turn's own gap, the one the stand-in keeps.
    expect(after.html).toContain('text-factor-[2] space-y-2.5');
  } finally {
    busy = false;
    clearFirstPromptPreview('project-session-fixture');
  }
});

test('opening a session commits only its newest 2 settled turns first and renders the older ones right after (KRTX-5779, KRTX-5854)', async () => {
  const TURNS = 30;
  const { first, after } = await mountLikeANavigation(
    Array.from({ length: TURNS }, (_, t) => exchange(`user-${t}`, t * 10 + 1, `synthetic question ${t}`, `synthetic answer ${t}`)).flat(),
  );
  // The newest 2 settled turns plus the trailing one, never the whole history.
  expect(first.turns).toBe(3);
  expect(first.text).toContain(`synthetic answer ${TURNS - 1}`);
  expect(first.text).toContain(`synthetic answer ${TURNS - 3}`);
  expect(first.text).not.toContain(`synthetic answer ${TURNS - 4}`);
  // The deferred pass brings every older turn, in order.
  expect(after.turns).toBe(TURNS);
  const answers = Array.from(after.text.matchAll(/synthetic answer (\d+)/g), (m) => Number(m[1]));
  expect(answers).toEqual(Array.from({ length: TURNS }, (_, t) => t));
});

test.each([
  // Three turns already overflow the view: the older ones wait for the deferred pass.
  { turnHeight: 600, commits: '3 → 30' },
  // One-line turns: the rows double, before the paint, until the view is full.
  { turnHeight: 130, commits: '3 → 5 → 9 → 30' },
  // A hidden chat measures 0: nothing to fill.
  { turnHeight: 0, commits: '3 → 30' },
])('the first paint fills the view with $turnHeight px turns (KRTX-5854)', async ({ turnHeight, commits }) => {
  const mounted = await mountLikeANavigation(
    Array.from({ length: 30 }, (_, t) => exchange(`user-${t}`, t * 10 + 1, `synthetic question ${t}`, `synthetic answer ${t}`)).flat(),
    { turnHeight },
  );
  expect(mounted.commits.join(' → ')).toBe(commits);
});

test('a link to a loaded turn stops the view following the end, right after the deferred pass scrolled there (KRTX-5854)', async () => {
  // Frames run at once, so the jump lands inside the window where a scroll still counts as the
  // view's own: still following, the next layout change took the reader back to the end.
  const frame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    queueMicrotask(() => callback(performance.now()));
    return 0;
  };
  const transcript = Array.from({ length: 30 }, (_, t) => exchange(`user-${t}`, t * 10 + 1, `synthetic question ${t}`, `synthetic answer ${t}`)).flat();
  try {
    const plain = await mountLikeANavigation(transcript, { turnHeight: 600 });
    expect(plain.after.html).toContain('data-follow="true"');
    const linked = await mountLikeANavigation(transcript, { turnHeight: 600, searchParams: 'm=user-12' });
    expect(linked.after.html).toContain('data-follow="false"');
  } finally {
    globalThis.requestAnimationFrame = frame;
  }
});

test('the first commit keeps the newest settled turns when turns with no reply trail the last answer (KRTX-5779)', async () => {
  const { FIRST_PAINT_SETTLED_TURNS } = await import('./session-chat');
  const TURNS = 30;
  const unanswered = (id: string, at: number, text: string) => ({
    info: { id, role: 'user', time: { created: at } },
    parts: [{ id: `${id}-text`, type: 'text', text }],
  });
  const { first, after } = await mountLikeANavigation([
    ...Array.from({ length: TURNS }, (_, t) => exchange(`user-${t}`, t * 10 + 1, `synthetic question ${t}`, `synthetic answer ${t}`)).flat(),
    unanswered('pending-0', TURNS * 10 + 1, 'synthetic pending 0'),
    unanswered('pending-1', TURNS * 10 + 11, 'synthetic pending 1'),
  ]);
  // The trailing turns (the last answer and both reply-less turns) plus the newest settled ones.
  expect(first.turns).toBe(FIRST_PAINT_SETTLED_TURNS + 3);
  expect(first.text).toContain('synthetic pending 1');
  expect(first.text).toContain(`synthetic answer ${TURNS - 1}`);
  expect(first.text).toContain(`synthetic answer ${TURNS - 1 - FIRST_PAINT_SETTLED_TURNS}`);
  expect(first.text).not.toContain(`synthetic answer ${TURNS - 2 - FIRST_PAINT_SETTLED_TURNS}`);
  expect(after.turns).toBe(TURNS + 2);
});

test('the first commit keeps the person\'s turn that hosts the newest agent reports (KRTX-5779)', async () => {
  // One prompt, then 29 sub-agent reports: every report folds into the prompt's row (`hostAgentRuns`).
  const REPORTS = 29;
  const notice = (n: number) =>
    [
      'A background subagent you started has finished. This message is from the platform, not from the user.',
      `task_id: ${String(n).padStart(8, '0')}-0b7c-4000-8000-2f1e00000000`,
      'status: completed',
      '',
      `<task_result>\nReport ${n}: synthetic result.\n</task_result>`,
    ].join('\n');
  const { first, after } = await mountLikeANavigation([
    ...exchange('prompt', 1, 'synthetic prompt for the agents', 'synthetic kickoff'),
    ...Array.from({ length: REPORTS }, (_, n) => exchange(`report-${n}`, n * 10 + 10, notice(n), `synthetic report answer ${n}`, true)).flat(),
  ]);
  // The host row draws the newest reports' answers in the first commit, not an empty fold.
  expect(first.text).toContain('synthetic prompt for the agents');
  expect(first.text).toContain(`synthetic report answer ${REPORTS - 1}`);
  expect(after.text).toContain(`synthetic report answer ${REPORTS - 1}`);
});

test('a quiet agent report says Working under its own words, inside the prompt it reports to', async () => {
  const report = 'A background subagent you started has finished. This message is from the platform, not from the user.\ntask_id: 00000001-0b7c-4000-8000-2f1e00000000\nstatus: completed\n\n<task_result>\nSynthetic result.\n</task_result>';
  const messages = [
    ...exchange('prompt', 1, 'synthetic prompt for the agents', 'synthetic kickoff'),
    ...exchange('report-1', 10, report, 'synthetic report answer', true),
  ];
  busy = true;
  workingTurnId = 'report-1';
  try {
    const { after } = await mountLikeANavigation(messages);
    expect(after.html.split('data-testid="session-working-row"')).toHaveLength(2);
    const host = after.html.slice(after.html.indexOf('data-turn-id="prompt"'), after.html.indexOf('data-turn-id="report-1"'));
    expect(host.indexOf('synthetic report answer')).toBeGreaterThan(-1);
    expect(host.indexOf('data-testid="session-working-row"')).toBeGreaterThan(host.indexOf('synthetic report answer'));
  } finally {
    busy = false;
    workingTurnId = 'user-fixture';
  }
  const { after } = await mountLikeANavigation(messages);
  expect(after.html).not.toContain('data-testid="session-working-row"');
});

// A running session can stream a whole reply before its prompt POST answers.
// The composer's send must still report the reply's first content, timed from
// when it showed, once the POST accepts the prompt (KRTX-5844).
test('a running-session reply shown in full before the prompt ACK is reported once, from when it showed', async () => {
  const { Window } = await import('happy-dom');
  const browser = new Window();
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
  for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
    Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
  }
  const { act, create } = await import('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let clock = 50_000;
  const now = spyOn(Date, 'now').mockImplementation(() => clock);
  const timings: unknown[] = [];
  const originalFetch = globalThis.fetch;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith('/prompt-timings')) timings.push(await request.json());
    return Response.json({ ok: true, turns: {}, models: [], providers: [], sessions: [], prompts: [] });
  }, { preconnect: originalFetch.preconnect });
  const posted = Promise.withResolvers<CreateSessionPromptInput>();
  const ack = Promise.withResolvers<void>();
  enqueuePrompt = async (input) => {
    posted.resolve(input);
    await ack.promise;
    return { state: 'pending', message_id: input.messageId };
  };
  busy = true;
  const client = new QueryClient();
  const tree = () => <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId="ses_runtime_fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  // The transcript in time order: the earlier turn, then the new prompt, then its reply.
  const replyFixture = (to: string, text: string) => ({
    info: { id: 'msg_zzzz_synthetic_reply', role: 'assistant', parentID: to, agent: 'build', time: { created: 4 } },
    parts: [{ id: 'msg_zzzz_synthetic_reply-text', type: 'text', text }],
  });
  const earlierTurn = [
    userFixture('msg_0000_synthetic_prompt', 'synthetic prompt'),
    { ...baseFixtureMessages[1], info: { ...baseFixtureMessages[1].info, id: 'msg_0001_synthetic_answer', parentID: 'msg_0000_synthetic_prompt' } },
  ];
  const promptFixture = (id: string) => ({ ...userFixture(id, 'synthetic timed prompt'), info: { id, role: 'user', time: { created: 3 } } });
  fixtureMessages = earlierTurn;
  let mounted: ReturnType<typeof create> | undefined;
  let sending: Promise<unknown> | undefined;
  try {
    await act(async () => { mounted = create(tree()); });
    clock = 51_000; // Enter
    await act(async () => { sending = Promise.resolve(composerProps?.onSend?.('synthetic timed prompt', [])); });
    const wire = await posted.promise;
    // The whole reply shows while the POST is still open.
    clock = 51_400;
    fixtureMessages = [...earlierTurn, promptFixture(wire.messageId), replyFixture(wire.messageId, 'synthetic early reply')];
    await act(async () => { mounted?.update(tree()); });
    expect(timings).toEqual([]);
    // The ACK arrives; the transcript does not change again.
    clock = 51_900;
    await act(async () => { ack.resolve(); await sending; });
    for (let i = 0; i < 50 && timings.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(timings).toEqual([{ message_id: wire.messageId, client_send_ms: 0, client_post_ms: 900, client_visible_ms: 400 }]);
    // A later chunk neither replaces the first observation nor reports again.
    clock = 52_500;
    fixtureMessages = [...earlierTurn, promptFixture(wire.messageId), replyFixture(wire.messageId, 'synthetic early reply, continued')];
    await act(async () => { mounted?.update(tree()); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timings).toHaveLength(1);
  } finally {
    ack.resolve();
    await act(async () => mounted?.unmount());
    now.mockRestore();
    enqueuePrompt = async () => undefined;
    busy = false;
    client.clear();
    globalThis.fetch = originalFetch;
    fixtureMessages = baseFixtureMessages;
  }
});

// Idle, the chat still renders: the scroll button flips, a query answers. Each render used to
// hand the settled list a new empty set of stopped prompts, so every row rendered (KRTX-6049).
test('an idle chat that renders again renders no settled row again', async () => {
  const { act, create } = await import('react-test-renderer');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const turns = Array.from({ length: 4 }, (_, t) => exchange(`user-${t}`, t * 10 + 1, `synthetic question ${t}`, `synthetic answer ${t}`)).flat();
  fixtureMessages = turns;
  const client = new QueryClient();
  const tree = () => <QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><SidebarProvider><SessionChat sessionId="session-fixture" projectId="project-fixture" projectSessionId="project-session-fixture" /></SidebarProvider></TestUiHost></IntlTestProvider></QueryClientProvider>;
  let mounted: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { mounted = create(tree()); });
    rowRenders.clear();
    // The same rows in a new list, as a store read hands them over.
    fixtureMessages = [...turns];
    await act(async () => mounted?.update(tree()));
    expect(rowRenders.get('user-3')).toBeGreaterThanOrEqual(1);
    expect([0, 1, 2].map((t) => rowRenders.get(`user-${t}`) ?? 0)).toEqual([0, 0, 0]);
  } finally {
    await act(async () => mounted?.unmount());
    fixtureMessages = baseFixtureMessages;
    rowRenders.clear();
    client.clear();
  }
});

// While the trailing answer streams, the settled turns above it must not
// render again: each frame used to hand `SettledTurnsList` a new empty prompt
// lookup and a new retry sender, so every historical row reconciled per frame.
// The transcript is a native v2 session log in the sync store, streamed with
// `log.*` frames, and the inbox is the real `useSessionPrompts`: its query
// cache, its `GET …/prompts` read and its control stream's queue frames.
describe('SessionChat settled turns while the answer streams', () => {
  const LOG = 'project-session-fixture';
  const THREAD = 'ses_runtime_fixture';
  const PROMPTS_KEY = realSdk.qk.project.sessionPrompts('project-fixture', LOG);
  const HISTORY = ['h1', 'h2', 'h3'];
  const at = (seq: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  const logMessage = (message_id: string, seq: number, role: 'user' | 'assistant', text: string, status: 'streaming' | 'complete' = 'complete'): SessionLogMessage => ({
    schema: sdk.SESSION_LOG_SCHEMA, v: sdk.SESSION_LOG_MINOR, message_id, thread_id: THREAD, seq, role, kind: 'turn', status, in_context: true,
    agent: 'build', model: role === 'assistant' ? { provider: 'mock', model: 'mock-model' } : null, usage: null,
    finish: role === 'assistant' && status === 'complete' ? 'stop' : null, error: null,
    created_at: at(seq), completed_at: status === 'complete' ? at(seq) : null,
    producer: { harness: 'pi', harness_version: '0', adapter_version: '0' },
    blocks: [{ type: 'text', id: 'b0', text }],
  });
  const settledHistory = HISTORY.flatMap((id, i) => [
    logMessage(`user-${id}`, i * 2 + 1, 'user', `synthetic question ${id}`),
    logMessage(`assistant-${id}`, i * 2 + 2, 'assistant', `synthetic answer ${id}`),
  ]);
  const head = { schema: sdk.SESSION_LOG_SCHEMA, v: sdk.SESSION_LOG_MINOR };
  const page: SessionLogPage = {
    generation: 1,
    session: { ...head, title: null, created_at: at(0), restore_grade: 'native', harness: { current: 'pi', history: [] }, selection: { agent: null, model: null }, todos: [], pending: { questions: [], permissions: [] } },
    threads: [{ ...head, thread_id: THREAD, parent_thread_id: null, spawned_by: null, agent: 'build', title: null, created_at: at(0) }],
    thread_id: THREAD,
    messages: [...settledHistory, logMessage('user-fixture', 7, 'user', 'synthetic live question'), logMessage('assistant-live', 8, 'assistant', 'word1', 'streaming')],
    has_more: false,
  };
  const settledRenders = () => HISTORY.map((id) => rowRenders.get(`user-${id}`) ?? 0);
  /** An inbox row the drain re-minted: the bubble painted as `user-h2` waits under `m-reminted`, with its file. */
  const remintedRow = (state: SessionPrompt['state'], filename: string): SessionPrompt => ({
    prompt_id: 'reminted', client_message_id: 'c-reminted', message_id: 'm-reminted', wire_message_id: 'user-h2',
    text: 'synthetic question h2', full_text: 'synthetic question h2', state, placement: 'transcript', reason: null,
    attempts: 0, last_error: null, attachments: [{ filename, mime: 'text/plain' }],
    created_at: at(0), available_at: at(0),
  });

  /**
   * `inbox`: the rows the cache already holds and `GET …/prompts` answers, or
   * `'unanswered'`: no cached read, and the read never answers.
   */
  async function mountStreaming(inbox: SessionPrompt[] | 'unanswered') {
    const { Window } = await import('happy-dom');
    const browser = new Window();
    Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: browser.document, configurable: true });
    for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot']) {
      Object.defineProperty(globalThis, name, { value: Reflect.get(browser, name), configurable: true });
    }
    const { act, create } = await import('react-test-renderer');
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const originalFetch = globalThis.fetch;
    const posted: Array<{ client_message_id?: string; parts?: unknown; overrides?: { directory?: string } }> = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/prompts')) return new Response(null, { status: 404 });
      const body = await request.json();
      posted.push(body);
      return Response.json({ ...remintedRow('queued', 'none'), prompt_id: 'posted', client_message_id: body.client_message_id, message_id: body.message_id, wire_message_id: body.message_id, attachments: [] });
    }, { preconnect: originalFetch.preconnect });
    // `GET …/prompts`: the hook lists through `listSessionPrompts`, which this file routes to `readInboxPrompts`.
    readInboxPrompts = inbox === 'unanswered' ? () => new Promise(() => {}) : async () => ({ prompts: inbox });
    // The control stream: `queue` pushes a `kortix.control.queue` frame.
    const frames: Array<Record<string, unknown>> = [];
    let wake = () => {};
    const push = (frame: Record<string, unknown>) => { frames.push(frame); wake(); };
    configureKortix({
      backendUrl: 'http://synthetic.local/v1',
      getToken: async () => 'synthetic-token',
      eventStreamTransport: async function* (request) {
        let open = true;
        request.signal.addEventListener('abort', () => { open = false; wake(); });
        while (open) {
          if (frames.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          const frame = frames.shift();
          if (frame) yield { data: JSON.stringify(frame) };
        }
      },
    });
    realInbox = true;
    busy = true;
    fixtureMessages = [];
    const store = realSdk.useSessionStateStore.getState();
    // Earlier tests leave their optimistic sends in the store: start from a clean one.
    store.reset();
    store.applySessionLogPage(LOG, page);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (inbox !== 'unanswered') client.setQueryData(PROMPTS_KEY, inbox);
    let mounted: ReturnType<typeof create> | undefined;
    await act(async () => {
      mounted = create(<QueryClientProvider client={client}><IntlTestProvider locale="en" messages={enMessages} onError={() => {}}><TestUiHost params={ROUTE} viewerId="viewer-1"><KortixWorkspaceProvider projectId="project-fixture"><SidebarProvider><SessionChat sessionId={THREAD} projectId="project-fixture" projectSessionId={LOG} /></SidebarProvider></KortixWorkspaceProvider></TestUiHost></IntlTestProvider></QueryClientProvider>);
    });
    let cseq = 0;
    await act(async () => { push({ type: 'kortix.stream.hello', channel: 'stream' }); });
    // A frame within the 50 ms transcript pace would join the next one: wait it out.
    const nextFrame = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    await nextFrame();
    rowRenders.clear();
    let seq = 1;
    return {
      posted,
      /** Streams `frames` more words of the trailing answer, one `log.block.delta` and one commit each. */
      stream: async (count: number) => {
        for (let i = 0; i < count; i++) {
          seq += 1;
          await act(async () => store.applySessionLogEvent(LOG, { type: 'log.block.delta', properties: { thread_id: THREAD, message_id: 'assistant-live', block_id: 'b0', delta: ` word${seq}` } }));
          await nextFrame();
        }
      },
      /** The inbox changes on the server: a queue frame on the control stream. */
      queue: async (prompts: SessionPrompt[]) => {
        cseq += 1;
        await act(async () => push({ channel: 'control', cepoch: 'capi_fixture', cseq, type: 'kortix.control.queue', at: 1, payload: { known: true, prompts, held: false, observed_at: at(10 + cseq) } }));
        await nextFrame();
      },
      /** The trailing turn ends: its final record replaces the streaming one. */
      settle: async () => {
        busy = false;
        const text = Array.from({ length: seq }, (_, i) => `word${i + 1}`).join(' ');
        await act(async () => store.applySessionLogEvent(LOG, { type: 'log.message', properties: { rev: 1, message: logMessage('assistant-live', 8, 'assistant', text) } }));
        await nextFrame();
      },
      text: () => JSON.stringify(mounted?.toJSON()),
      act,
      unmount: async () => {
        await act(async () => mounted?.unmount());
        client.clear();
        store.dropSessionLog(LOG);
        globalThis.fetch = originalFetch;
        readInboxPrompts = async () => ({ prompts: [] });
        realInbox = false;
        busy = false;
        runtimeSession = { data: { id: 'session-fixture' }, isFetched: true };
        fixtureMessages = baseFixtureMessages;
        rowRenders.clear();
        lastRowProps.clear();
      },
    };
  }

  test.each([
    { inbox: 'an already-read empty inbox', rows: [] as SessionPrompt[] },
    { inbox: 'an inbox whose read has not answered', rows: 'unanswered' as const },
  ])('with $inbox, streaming renders no settled row again', async ({ rows }) => {
    const chat = await mountStreaming(rows);
    try {
      await chat.stream(8);
      expect(settledRenders()).toEqual([0, 0, 0]);
      // The trailing answer did stream: every frame reached the live row.
      expect(rowRenders.get('user-fixture')).toBeGreaterThanOrEqual(8);
      expect(JSON.stringify(lastRowProps.get('user-fixture')?.turn)).toContain('word9');
      // The turn ends: the whole reply and every settled answer are on screen.
      await chat.settle();
      for (let i = 1; i <= 9; i++) expect(chat.text()).toContain(`word${i}`);
      for (const id of HISTORY) expect(chat.text()).toContain(`synthetic answer ${id}`);
    } finally {
      await chat.unmount();
    }
  });

  // A send the log has not put (a retained failed send, a re-minted id not paired
  // yet) is a v1 row: the thread draws it after the streaming answer.
  test('with a v1 row the log does not hold, streaming renders no settled row again', async () => {
    const chat = await mountStreaming([]);
    try {
      await chat.act(async () => realSdk.beginOptimisticSend(THREAD, 'msg-synthetic-unsent', 'synthetic unsent prompt'));
      expect(chat.text()).toContain('synthetic unsent prompt');
      rowRenders.clear();
      await chat.stream(8);
      expect(settledRenders()).toEqual([0, 0, 0]);
      expect(rowRenders.get('user-fixture')).toBeGreaterThanOrEqual(8);
      expect(JSON.stringify(lastRowProps.get('user-fixture')?.turn)).toContain('word9');
      await chat.settle();
      for (let i = 1; i <= 9; i++) expect(chat.text()).toContain(`word${i}`);
      for (const id of HISTORY) expect(chat.text()).toContain(`synthetic answer ${id}`);
      expect(chat.text()).toContain('synthetic unsent prompt');
    } finally {
      await chat.unmount();
    }
  });

  test('a re-minted inbox row still updates the attachment of its settled bubble', async () => {
    const chat = await mountStreaming([remintedRow('queued', 'synthetic-notes.txt')]);
    try {
      await chat.stream(2);
      expect(lastRowProps.get('user-h2')?.pendingAttachments).toEqual([{ filename: 'synthetic-notes.txt', mime: 'text/plain' }]);
      // The inbox moves on mid-stream: the settled bubble reads the new row.
      await chat.queue([remintedRow('delivering', 'synthetic-notes-v2.txt')]);
      await chat.stream(1);
      expect(lastRowProps.get('user-h2')?.pendingAttachments).toEqual([{ filename: 'synthetic-notes-v2.txt', mime: 'text/plain' }]);
      expect(chat.text()).toContain('synthetic-notes-v2.txt');
    } finally {
      await chat.unmount();
    }
  });

  test('Retry on a retained failed send, from a row painted before the stream, sends once with the latest session state', async () => {
    const { useHeldSendFailureStore } = await import('../composer/stores/session-composer-handoff-store');
    const { captureAttachmentSubmission } = await import('../composer/attachment-submission');
    const controller = { attachments: [], reclaim: () => {}, submit: () => {}, retry: () => {}, forget: () => {}, whenReady: async () => [] };
    const submission = captureAttachmentSubmission([], controller);
    if (!submission) throw new Error('no attachment submission');
    runtimeSession = { data: { id: 'session-fixture', directory: '/synthetic/before' }, isFetched: true };
    const chat = await mountStreaming([]);
    try {
      await chat.act(async () => {
        useHeldSendFailureStore.getState().setHeldSendFailure(THREAD, 'user-h1', {
          message: 'synthetic upload failure',
          send: { text: 'synthetic question h1', attachments: submission, overrides: { clientMessageId: 'c-held-h1' } },
        });
      });
      const painted = lastRowProps.get('user-h1');
      rowRenders.clear();
      // The sender's input changes after the row painted: the runtime session moved.
      runtimeSession = { data: { id: 'session-fixture', directory: '/synthetic/after' }, isFetched: true };
      await chat.stream(4);
      expect(settledRenders()).toEqual([0, 0, 0]);
      await chat.act(async () => { painted?.uploadStatus?.onRetry?.(); });
      for (let i = 0; i < 50 && chat.posted.length === 0; i++) await chat.act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
      expect(chat.posted).toHaveLength(1);
      expect({ parts: chat.posted[0]?.parts, clientMessageId: chat.posted[0]?.client_message_id, directory: chat.posted[0]?.overrides?.directory }).toEqual({
        parts: [{ type: 'text', text: 'synthetic question h1' }],
        clientMessageId: 'c-held-h1',
        directory: '/synthetic/after',
      });
      expect(useHeldSendFailureStore.getState().failuresBySession[THREAD]?.['user-h1']).toBeUndefined();
    } finally {
      await chat.unmount();
    }
  });
});
