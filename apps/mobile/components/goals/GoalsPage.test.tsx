import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- react-test-renderer types lag React 19
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { WorkspaceGoal, WorkspaceGoalCapabilities } from '@kortix/sdk';
import { mockGraph } from '@/lib/testing/mock-graph';

const host =
  (name: string) =>
  ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children);

type ConfirmCall = {
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
};

let flagState = { enabled: true, isLoading: false };
let focusedState = true;
let goalsQueryState: {
  data: WorkspaceGoal[] | undefined;
  isLoading: boolean;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  refetch: ReturnType<typeof mock>;
} = {
  data: [],
  isLoading: false,
  isPending: false,
  isError: false,
  error: null,
  refetch: mock(async () => {}),
};
let controlPending = false;
const goalsQueryCalls: Array<{ projectId: string | null; options?: { poll?: boolean } }> = [];
const mutateMock = mock(
  (
    _vars: { goal: WorkspaceGoal; action: 'pause' | 'resume' | 'stop'; reason?: string },
    _opts?: { onSuccess?: () => void; onError?: (err: unknown) => void },
  ) => {},
);
const sheetPresentMock = mock(() => {});
const sheetDismissMock = mock(() => {});
const confirmCalls: ConfirmCall[] = [];
const toastSuccessMock = mock((_msg: string) => {});
const toastErrorMock = mock((_msg: string) => {});

const FakeBottomSheetModal = React.forwardRef(function FakeBottomSheetModal(
  props: React.PropsWithChildren<{ title?: string; onDismiss?: () => void }>,
  ref: React.Ref<{ present: () => void; dismiss: () => void }>,
) {
  React.useImperativeHandle(ref, () => ({
    present: sheetPresentMock,
    dismiss: sheetDismissMock,
  }));
  return React.createElement('sheet', { title: props.title, onDismiss: props.onDismiss }, props.children);
});

await mockGraph(['@/components/goals/GoalsPage'], ['@kortix/sdk'], {
  'react-native': {
    View: host('view'),
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  },
  'expo-router': {
    useIsFocused: () => focusedState,
  },
  'react-native-safe-area-context': {
    useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
  },
  '@kortix/sdk/react': {
    useFeatureFlag: () => flagState,
    useWorkspaceGoals: (projectId: string | null, options?: { poll?: boolean }) => {
      goalsQueryCalls.push({ projectId, options });
      return goalsQueryState;
    },
    useWorkspaceGoalControl: () => ({
      mutate: mutateMock,
      isPending: controlPending,
    }),
  },
  'components/kortix/confirm-dialog': {
    useConfirmDialog: () => ({
      confirm: (opts: ConfirmCall) => confirmCalls.push(opts),
      dialog: null,
    }),
  },
  'components/kortix/page-content': { PageContent: host('page-content') },
  'components/kortix/page-header': { PageHeader: host('page-header') },
  'components/kortix/page-list': {
    PageList: ({
      isLoading,
      errorMessage,
      onRetry,
      emptyLabel,
      data,
      renderItem,
      keyExtractor,
      children,
    }: React.PropsWithChildren<{
      isLoading?: boolean;
      errorMessage?: string | null;
      onRetry?: () => void;
      emptyLabel?: string | null;
      data?: readonly unknown[];
      renderItem?: (item: unknown, index: number) => React.ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
    }>) => {
      if (isLoading) return React.createElement('page-loading');
      if (errorMessage) return React.createElement('page-error', { message: errorMessage, onRetry });
      if (emptyLabel) return React.createElement('page-empty', { label: emptyLabel });
      if (data && renderItem) {
        return React.createElement(
          'page-list',
          null,
          data.map((item, index) =>
            React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : index }, renderItem(item, index)),
          ),
        );
      }
      return React.createElement('page-list', null, children);
    },
  },
  'components/kortix/settings-list': {
    SettingsGroup: host('settings-group'),
    SettingsGroupItem: host('settings-group-item'),
    SettingsRow: ({
      right,
      ...props
    }: {
      label?: string;
      description?: string;
      value?: string;
      accessibilityLabel?: string;
      onPress?: () => void;
      right?: React.ReactNode;
    }) => React.createElement('settings-row', props, right),
  },
  'components/kortix/sheet': {
    KortixBottomSheetModal: FakeBottomSheetModal,
  },
  'components/kortix/sheet-parts': {
    SheetScrollView: host('sheet-scroll'),
  },
  'components/kortix/toast-provider': {
    useToast: () => ({ success: toastSuccessMock, error: toastErrorMock }),
  },
  'components/ui/button': { Button: host('button') },
  'components/ui/icon': { Icon: host('icon') },
  'components/ui/text': { Text: host('text') },
  'lib/haptics': {
    haptics: { tap() {}, medium() {}, success() {}, warning() {} },
  },
  'lib/projects/triggers-format': {
    relativeTime: (iso: string) => `rel(${iso.slice(0, 10)})`,
  },
});

const { WorkspaceGoalConflictError } = await import('@kortix/sdk');
const { GoalsPage } = await import('./GoalsPage');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

let tree: ReactTestRenderer | undefined;

function makeGoal(overrides: {
  goalId: string;
  title: string;
  state: WorkspaceGoal['record']['state'];
  updatedAt: string;
  pausedAt?: string | null;
  blockedReason?: WorkspaceGoal['blockedReason'];
  waitingOn?: string | null;
  summary?: string;
  agent?: string | null;
  criteria?: WorkspaceGoal['criteria'];
  capabilities?: Partial<WorkspaceGoalCapabilities>;
}): WorkspaceGoal {
  const capabilities: WorkspaceGoalCapabilities = {
    read: true,
    edit: false,
    pause: false,
    resume: false,
    stop: false,
    restart: false,
    answer: false,
    edit_criteria: false,
    ...overrides.capabilities,
  };
  const criteria = overrides.criteria ?? [];
  return {
    slug: overrides.goalId,
    scope: 'personal',
    driveId: 'drive-1',
    folder: `/Goals/${overrides.goalId}`,
    goal: null,
    heartbeat: null,
    coordinatorSessionId: null,
    health: { state: 'healthy', issues: [] },
    projectId: 'proj-1',
    goalId: overrides.goalId,
    revision: 1,
    capabilities,
    blockedReason: overrides.blockedReason ?? null,
    verification: null,
    criteria,
    record: {
      goal_id: overrides.goalId,
      project_id: 'proj-1',
      revision: 1,
      title: overrides.title,
      state: overrides.state,
      waiting_on: overrides.waitingOn ?? null,
      chase_at: null,
      summary: overrides.summary ?? '',
      paused_at: overrides.pausedAt ?? null,
      paused_by_user_id: null,
      stopped_at: null,
      blocked_reason: overrides.blockedReason ?? null,
      assigned_user_id: null,
      created_by_user_id: 'user-1',
      agent: overrides.agent ?? 'kortix',
      space: null,
      drive_id: 'drive-1',
      folder: `/Goals/${overrides.goalId}`,
      box_folder: `/drives/me/Goals/${overrides.goalId}`,
      slug: overrides.goalId,
      owner_session_id: null,
      sessions: [],
      criteria_revision: 1,
      criteria,
      verification: null,
      heartbeat_every: '1h',
      next_wake_at: null,
      last_wake_at: null,
      max_wakes_per_day: 24,
      wakes_today: 0,
      max_sessions: 5,
      provenance: 'api',
      created_at: overrides.updatedAt,
      updated_at: overrides.updatedAt,
      capabilities,
    },
  };
}

function textOf(node: ReactTestInstance): string[] {
  return node.findAllByType('text' as never).map((el: ReactTestInstance) => {
    const { children } = el.props;
    return Array.isArray(children) ? children.join('') : String(children ?? '');
  });
}

function sheetActionButtons(root: ReactTestInstance): Array<{ label: string; button: ReactTestInstance }> {
  const sheet = root.findByType('sheet' as never);
  return sheet.findAllByType('button' as never).map((button: ReactTestInstance) => ({
    label: textOf(button).join(''),
    button,
  }));
}

function renderPage() {
  act(() => {
    tree = create(<GoalsPage projectId="proj-1" onOpenMenu={() => {}} />);
  });
  return tree!.root;
}

beforeEach(() => {
  flagState = { enabled: true, isLoading: false };
  focusedState = true;
  goalsQueryState = {
    data: [],
    isLoading: false,
    isPending: false,
    isError: false,
    error: null,
    refetch: mock(async () => {}),
  };
  controlPending = false;
  goalsQueryCalls.length = 0;
  mutateMock.mockReset();
  sheetPresentMock.mockReset();
  sheetDismissMock.mockReset();
  confirmCalls.length = 0;
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

test('renders active and completed goals grouped and sorted newest-first', () => {
  const olderActive = makeGoal({
    goalId: 'goal-old',
    title: 'Ship release notes',
    state: 'active',
    pausedAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    criteria: [
      { id: 'c1', text: 'Draft notes', reported_met: true, evidence: null, verified: true },
      { id: 'c2', text: 'Publish', reported_met: false, evidence: null, verified: false },
    ],
  });
  const newerActive = makeGoal({
    goalId: 'goal-new',
    title: 'Fix CI flakiness',
    state: 'active',
    updatedAt: '2026-12-10T10:00:00Z',
  });
  const doneGoal = makeGoal({
    goalId: 'goal-done',
    title: 'Upgrade dependencies',
    state: 'done',
    updatedAt: '2026-12-05T10:00:00Z',
  });
  goalsQueryState.data = [olderActive, doneGoal, newerActive];

  const root = renderPage();
  const list = root.findByType('page-list' as never);
  const headers = list
    .findAllByType('text' as never)
    .filter((el: ReactTestInstance) => el.props.variant === 'muted')
    .map((el: ReactTestInstance) => String(el.props.children ?? ''));

  expect(headers).toEqual(['Active', 'Completed']);

  const allRows = list.findAllByType('settings-row' as never);
  expect(allRows.map((r: ReactTestInstance) => r.props.label)).toEqual([
    'Fix CI flakiness',
    'Ship release notes',
    'Upgrade dependencies',
  ]);
  expect(allRows[1].props.description).toContain('1/2 criteria');
  expect(allRows[0].props.accessibilityLabel).toBe('Fix CI flakiness, Active');
  expect(allRows[1].props.accessibilityLabel).toBe('Ship release notes, Paused');
  expect(allRows[2].props.accessibilityLabel).toBe('Upgrade dependencies, Done');
});

test('handles goals missing record.updated_at without crashing (C1)', () => {
  const missingUpdated = makeGoal({
    goalId: 'goal-null',
    title: 'Goal without timestamp',
    state: 'active',
    updatedAt: '2026-12-01T10:00:00Z',
  });
  (missingUpdated.record as { updated_at: string | null }).updated_at = null;
  const dated = makeGoal({
    goalId: 'goal-dated',
    title: 'Dated goal',
    state: 'active',
    updatedAt: '2026-12-10T10:00:00Z',
  });
  goalsQueryState.data = [missingUpdated, dated];

  const root = renderPage();
  const rows = root.findByType('page-list' as never).findAllByType('settings-row' as never);
  expect(rows.map((r: ReactTestInstance) => r.props.label)).toEqual(['Dated goal', 'Goal without timestamp']);
});

test('opens detail sheet on row press and shows goal summary, blocked reason, and criteria', () => {
  const goal = makeGoal({
    goalId: 'goal-1',
    title: 'Migrate billing webhook',
    state: 'active',
    updatedAt: '2026-12-12T12:00:00Z',
    blockedReason: 'credits',
    waitingOn: 'Confirm webhook signing secret',
    summary: 'Waiting for credits top-up before running verifier.',
    criteria: [
      { id: 'c1', text: 'Handler verified', reported_met: true, evidence: null, verified: true },
      { id: 'c2', text: 'Replay test passed', reported_met: true, evidence: null, verified: false },
    ],
  });
  goalsQueryState.data = [goal];

  const root = renderPage();
  const row = root.findByType('page-list' as never).findByType('settings-row' as never);

  act(() => {
    row.props.onPress();
  });

  expect(sheetPresentMock).toHaveBeenCalledTimes(1);
  const sheet = root.findByType('sheet' as never);
  expect(sheet.props.title).toBe('Migrate billing webhook');

  const detailRows = sheet.findAllByType('settings-row' as never);
  expect(detailRows.some((r: ReactTestInstance) => r.props.label === 'Blocked' && r.props.value === 'Out of credits')).toBe(true);
  expect(detailRows.some((r: ReactTestInstance) => r.props.label === 'Confirm webhook signing secret')).toBe(true);
  expect(detailRows.some((r: ReactTestInstance) => r.props.label === 'Waiting for credits top-up before running verifier.')).toBe(true);
  expect(detailRows.some((r: ReactTestInstance) => r.props.label === 'Handler verified' && r.props.value === 'Verified')).toBe(true);
  expect(detailRows.some((r: ReactTestInstance) => r.props.label === 'Replay test passed' && r.props.value === 'Reported')).toBe(true);
});

test('gates Pause, Resume, and Stop buttons on goal capabilities and wires control mutations', () => {
  const pauseAndStopGoal = makeGoal({
    goalId: 'goal-active',
    title: 'Active goal',
    state: 'active',
    updatedAt: '2026-12-12T12:00:00Z',
    capabilities: { pause: true, resume: false, stop: true },
  });
  const resumeOnlyGoal = makeGoal({
    goalId: 'goal-paused',
    title: 'Paused goal',
    state: 'active',
    pausedAt: '2026-12-11T12:00:00Z',
    updatedAt: '2026-12-11T12:00:00Z',
    capabilities: { pause: false, resume: true, stop: false },
  });
  const readOnlyGoal = makeGoal({
    goalId: 'goal-readonly',
    title: 'Read-only goal',
    state: 'active',
    updatedAt: '2026-12-10T12:00:00Z',
    capabilities: { pause: false, resume: false, stop: false },
  });
  goalsQueryState.data = [pauseAndStopGoal, resumeOnlyGoal, readOnlyGoal];

  const root = renderPage();
  const rows = root.findByType('page-list' as never).findAllByType('settings-row' as never);

  // 1. Active goal: Pause + Stop goal only (no Resume).
  act(() => rows[0].props.onPress());
  let actions = sheetActionButtons(root);
  expect(actions.map((a) => a.label)).toEqual(['Pause', 'Stop goal']);
  // Stop goal icon uses destructive-foreground for contrast in dark mode (F1).
  expect(actions[1].button.findByType('icon' as never).props.className).toBe('text-destructive-foreground');

  act(() => actions[0].button.props.onPress());
  expect(mutateMock).toHaveBeenCalledTimes(1);
  expect(mutateMock.mock.calls[0][0]).toEqual({
    goal: pauseAndStopGoal,
    action: 'pause',
    reason: 'Paused from mobile',
  });

  // Conflict errors surface a helpful stale-revision toast.
  const onError = mutateMock.mock.calls[0][1]?.onError;
  const conflict = new WorkspaceGoalConflictError(
    { message: 'conflict', status: 409 } as any,
    pauseAndStopGoal,
  );
  act(() => onError?.(conflict));
  expect(toastErrorMock).toHaveBeenCalledWith('This goal changed. Review the latest status and try again.');

  // Stop goal opens destructive confirmation before mutating.
  act(() => actions[1].button.props.onPress());
  expect(confirmCalls).toHaveLength(1);
  expect(confirmCalls[0].destructive).toBe(true);
  expect(mutateMock).toHaveBeenCalledTimes(1);
  act(() => confirmCalls[0].onConfirm());
  expect(mutateMock).toHaveBeenCalledTimes(2);
  expect(mutateMock.mock.calls[1][0]).toEqual({
    goal: pauseAndStopGoal,
    action: 'stop',
    reason: 'Stopped from mobile',
  });

  // 2. Paused goal: Resume only (no Pause, no Stop goal).
  act(() => rows[1].props.onPress());
  actions = sheetActionButtons(root);
  expect(actions.map((a) => a.label)).toEqual(['Resume']);

  act(() => actions[0].button.props.onPress());
  expect(mutateMock).toHaveBeenCalledTimes(3);
  expect(mutateMock.mock.calls[2][0]).toEqual({
    goal: resumeOnlyGoal,
    action: 'resume',
  });

  // 3. Read-only goal: zero action buttons.
  act(() => rows[2].props.onPress());
  expect(sheetActionButtons(root)).toEqual([]);
});

test('handles empty, feature-flag-off, loading, offline-paused, blur polling, and error states', () => {
  // Feature flag off: does not fetch goals and renders disabled empty state.
  flagState = { enabled: false, isLoading: false };
  let root = renderPage();
  expect(goalsQueryCalls.at(-1)?.projectId).toBeNull();
  expect(root.findByType('page-empty' as never).props.label).toBe('Goals are not enabled for this workspace');
  act(() => tree?.unmount());

  // Feature flag on, empty list.
  flagState = { enabled: true, isLoading: false };
  goalsQueryState.data = [];
  root = renderPage();
  expect(goalsQueryCalls.at(-1)).toEqual({ projectId: 'proj-1', options: { poll: true } });
  expect(root.findByType('page-empty' as never).props.label).toBe('No goals yet');
  act(() => tree?.unmount());

  // Blurred screen pauses polling only, keeping projectId so cached data stays mounted (L7).
  focusedState = false;
  root = renderPage();
  expect(goalsQueryCalls.at(-1)).toEqual({ projectId: 'proj-1', options: { poll: false } });
  act(() => tree?.unmount());
  focusedState = true;

  // Error state with retry wiring.
  goalsQueryState.isError = true;
  goalsQueryState.error = new Error('Gateway unavailable');
  root = renderPage();
  const errorEl = root.findByType('page-error' as never);
  expect(errorEl.props.message).toBe('Gateway unavailable');
  act(() => errorEl.props.onRetry());
  expect(goalsQueryState.refetch).toHaveBeenCalledTimes(1);
  act(() => tree?.unmount());

  // Offline paused first load (isPending true, isLoading false) renders loading state (B9).
  goalsQueryState.isError = false;
  goalsQueryState.isLoading = false;
  goalsQueryState.isPending = true;
  root = renderPage();
  expect(root.findAllByType('page-loading' as never)).toHaveLength(1);
});
