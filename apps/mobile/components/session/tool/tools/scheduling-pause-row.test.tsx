/**
 * The paused-scheduling row under a tool call, rendered: the SDK rule
 * (`useSchedulingPauseNotice`), TanStack Query and the SDK stay real; the
 * live state and each row are seeded into the query cache under the keys web
 * reads (`qk.project.schedulingState`, `qk.project.scheduledTrigger`),
 * and the row chrome is a stand-in printing its title, status and footer.
 * Proves: paused with both rights (the reminder sentence and both actions),
 * no rights (who can resume, no buttons), a webhook row (no "Run just this
 * one"), a row stored exempt (the quiet line after a reload), and nothing
 * once resumed, while the live state is missing, or once the row is removed.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix, type ScheduledTriggerCall, type SchedulingState, type WorkspaceSchedulingState } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { mockGraph } from '@/lib/testing/mock-graph';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const none = () => null;

await mockGraph(
  ['components/session/tool/tools/scheduling-pause-row.tsx'],
  ['@kortix/sdk', '@kortix/sdk/react', 'zustand', 'zustand/middleware', '@tanstack/react-query', 'lib/session/scheduling-pause'],
  {
    'react-native': { View: host('view'), StyleSheet: { create: (s: unknown) => s, flatten: (s: unknown) => s }, Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios } },
    'react-i18next': { useTranslation: () => ({ t: (k: string) => k }) },
    nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
    '@/lib/utils/theme': { THEME: { light: { secondary: 'sec', card: 'card' }, dark: { secondary: 'sec', card: 'card' } } },
    '@/components/ui/text': { Text: host('text') },
    '@/components/ui/button': { Button: host('button') },
    '@/components/ui/icon': { Icon: none },
    '@/components/kortix/kortix-loader': { KortixLoader: none },
    '@/components/kortix/toast-provider': { useToast: () => ({ success: () => {}, error: () => {} }) },
    '@/components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm: () => {}, dialog: null }) },
    '@/lib/haptics': { haptics: { success: () => {} } },
    '@/lib/icons': { PauseIcon: none },
    'components/session/tool/shared/result-row': { RESULT_ROW_TILE: 40 },
    'components/session/tool/shared/styles': {
      TURN_SPACE: { radiusMd: 8, radiusSm: 6 },
      TURN_TYPE: { xs: {}, sm: {} },
      useTurnPalette: () => ({ foreground: 'fg', mutedForeground: 'mfg', success: 'ok' }),
    },
    'components/session/tool/tools/connector-connect-row': {
      ConnectRowShell: ({ title, status, footer }: { title: string; status: string; footer?: React.ReactNode }) => (
        <view>
          <text>{title}</text>
          <text>{status}</text>
          {footer}
        </view>
      ),
    },
  },
);

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
// Nothing reaches the network: every read is seeded and never stale.
globalThis.fetch = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;

const PROJECT = 'synthetic-project';
const LOOP = 'reminder.0123456789ab';
const LIVE: WorkspaceSchedulingState = {
  paused: true,
  account_paused: true,
  project_paused: false,
  can_resume_account: true,
  can_resume_project: true,
  can_exempt: true,
};
// The call's own state: an agent's credential, so every right reads false.
const REPORTED: SchedulingState = { ...LIVE, exempt: false, can_resume_account: false, can_resume_project: false, can_exempt: false };
const armed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, sessionId: 'synthetic-session', scheduling: REPORTED };
const row = (extra: Record<string, unknown> = {}) => ({ id: LOOP, enabled: true, source: { type: 'schedule' }, ...extra });

let SchedulingPauseRow: typeof import('./scheduling-pause-row').SchedulingPauseRow;
beforeAll(async () => {
  ({ SchedulingPauseRow } = await import('./scheduling-pause-row'));
});

type DrawOptions = { live?: WorkspaceSchedulingState; rows?: Record<string, unknown>[]; triggers?: ScheduledTriggerCall[] };

async function draw(options: DrawOptions): Promise<string[]> {
  return (await drawTree(options)).texts;
}

/** The texts, and each button's label: a button is a real `Button`, never a link or hidden text. */
async function drawTree(options: DrawOptions): Promise<{ texts: string[]; buttons: { label: string; variant: unknown }[] }> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (options.live) client.setQueryData(qk.project.schedulingState(PROJECT), options.live);
  if (options.rows) {
    // Each held row is read by itself; a row not in `rows` reads as removed (null).
    for (const trigger of options.triggers ?? [armed]) {
      client.setQueryData(qk.project.scheduledTrigger(PROJECT, trigger.id), options.rows.find((r) => r.id === trigger.id) ?? null);
    }
  }
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <SchedulingPauseRow projectId={PROJECT} triggers={options.triggers ?? [armed]} />
      </QueryClientProvider>,
    );
  });
  const textOf = (node: ReactTestRenderer['root']) =>
    node.findAll((n) => (n.type as unknown) === 'text').flatMap((n) => n.children.filter((c): c is string => typeof c === 'string'));
  const texts = textOf(renderer!.root);
  const buttons = renderer!.root
    .findAll((node) => (node.type as unknown) === 'button')
    .map((node) => ({ label: textOf(node).join(''), variant: node.props.variant }));
  act(() => renderer!.unmount());
  return { texts, buttons };
}

describe('SchedulingPauseRow', () => {
  test('paused, with both rights: the reminder sentence, Resume and "Run just this one"', async () => {
    expect(await draw({ live: LIVE, rows: [row()] })).toEqual([
      'triggers.pausedNotice.title',
      'triggers.pausedNotice.bodyReminder',
      'triggers.pausedNotice.runThisOne',
      'triggers.pausedNotice.resume',
    ]);
  });

  test('no rights while the account is paused: no buttons, and it names an owner or admin', async () => {
    const texts = await draw({ live: { ...LIVE, can_resume_account: false, can_resume_project: false, can_exempt: false }, rows: [row()] });
    expect(texts).toEqual(['triggers.pausedNotice.title', 'triggers.pausedNotice.bodyReminder', 'triggers.pausedNotice.askOwner']);
  });

  test('a webhook row: Resume only, no dead-end "Run just this one"', async () => {
    const hook: ScheduledTriggerCall = { kind: 'runtime', id: 'trigger.0123456789ab', scheduling: REPORTED };
    const texts = await draw({ live: LIVE, rows: [row({ id: hook.id, source: { type: 'webhook' } })], triggers: [hook] });
    expect(texts).toEqual(['triggers.pausedNotice.title', 'triggers.pausedNotice.bodyTrigger', 'triggers.pausedNotice.resume']);
  });

  test('a row paused by itself or auto-paused: Resume only, no "Run just this one"', async () => {
    for (const extra of [{ enabled: false }, { auto_paused: true }]) {
      expect(await draw({ live: LIVE, rows: [row(extra)] })).toEqual(['triggers.pausedNotice.title', 'triggers.pausedNotice.bodyReminder', 'triggers.pausedNotice.resume']);
    }
  });

  test('the stored row is exempt (after a reload): the quiet line only', async () => {
    expect(await draw({ live: LIVE, rows: [row({ pause_exempt: true })] })).toEqual(['triggers.pausedNotice.runningWhilePaused']);
  });

  test('resumed, live state not loaded, or row removed: nothing', async () => {
    expect(await draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()] })).toEqual([]);
    expect(await draw({ rows: [row()] })).toEqual([]);
    expect(await draw({ live: LIVE, rows: [] })).toEqual([]);
  });

  test('no reported state (a daemon older than the card): the live state and the stored row decide', async () => {
    const unreported = { ...armed, scheduling: null };
    expect(await draw({ live: LIVE, rows: [row()], triggers: [unreported] })).toContain('triggers.pausedNotice.title');
    expect(await draw({ live: { ...LIVE, paused: false, account_paused: false }, rows: [row()], triggers: [unreported] })).toEqual([]);
    expect(await draw({ live: LIVE, rows: [row({ enabled: false })], triggers: [unreported] })).toEqual([]);
  });

  test('a held follow-up a `list` named (no reported state): both actions are real buttons, Run just this one primary, then Resume as the warning-tinted ghost', async () => {
    const listed: ScheduledTriggerCall = { kind: 'reminder', id: LOOP, scheduling: null, listed: true };
    const { texts, buttons } = await drawTree({ live: LIVE, rows: [row()], triggers: [listed] });
    expect(texts[0]).toBe('triggers.pausedNotice.title');
    expect(buttons).toEqual([
      { label: 'triggers.pausedNotice.runThisOne', variant: undefined },
      { label: 'triggers.pausedNotice.resume', variant: 'ghost' },
    ]);
  });

  test('two held rows from a list: "Run just these"', async () => {
    const a: ScheduledTriggerCall = { kind: 'reminder', id: 'reminder.aaaaaaaaaaaa', scheduling: null, listed: true };
    const b: ScheduledTriggerCall = { kind: 'reminder', id: 'reminder.bbbbbbbbbbbb', scheduling: null, listed: true };
    const { buttons } = await drawTree({ live: LIVE, rows: [row({ id: a.id }), row({ id: b.id })], triggers: [a, b] });
    expect(buttons.map((button) => button.label)).toEqual(['triggers.pausedNotice.runThese', 'triggers.pausedNotice.resume']);
  });
});
