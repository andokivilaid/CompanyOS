import { afterEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import type { ApiReviewWork, ChangeRequest, ProjectCommitDetail, ProjectSandboxHealth, ProjectSession, ProjectSessionGroup, ProjectTrigger, SessionAsk, SessionAuditAction } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import deMessages from '../../../../apps/web/translations/de.json';
import frMessages from '../../../../apps/web/translations/fr.json';

const win = new Window({ url: 'http://localhost/workspaces/p1/sessions' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage,
  Event: win.Event, CustomEvent: win.CustomEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
  requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, DOMRect: win.DOMRect, CSS: win.CSS,
});

// A fold in motion when a test unmounts it rejects through happy-dom's `animate`; without it, motion runs in JS.
Reflect.deleteProperty(win.Element.prototype, 'animate');

// The Review page's rows are in its list, closed at first.
win.localStorage.setItem('kortix:review-list-open', '1');

// Noon: hours ago is still "Today", whenever this runs.
setSystemTime(new Date().setHours(12, 0, 0, 0));

/** Half a minute past the hour, so a slow run cannot reach the next unit. */
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();

const SESSION: ProjectSession = {
  session_id: 's1', project_id: 'p1', account_id: 'a1', branch_name: 's1', base_ref: 'dev',
  sandbox_provider: null, sandbox_id: null, sandbox_url: null, name: 'Report', custom_name: null,
  agent_name: null, status: 'stopped', error: null, metadata: {}, runtime_sessions: [], group_id: 'g1',
  created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};
const SPACE: ProjectSessionGroup = {
  group_id: 'g1', name: 'Launch', position: 0, created_by: null, created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
  last_activity_at: HOURS_AGO(3), memory_updated_at: HOURS_AGO(3),
};
const CHANGE_REQUEST: ChangeRequest = {
  cr_id: 'cr1', account_id: 'a1', project_id: 'p1', number: 7, title: 'Fix', description: '', base_ref: 'dev',
  head_ref: 'fix', status: 'open', head_commit_sha: null, base_commit_sha: null, origin_session_id: null,
  created_by: 'u1', merged_at: null, merged_by: null, merge_commit_sha: null, closed_at: null, closed_by: null,
  metadata: {}, created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};
const COMMIT: ProjectCommitDetail = {
  hash: 'a'.repeat(40), short_hash: 'aaaaaaa', parents: [], author_name: 'Ada', author_email: 'ada@example.test',
  authored_at: HOURS_AGO(3), committer_name: 'Ada', committer_email: 'ada@example.test', committed_at: HOURS_AGO(3),
  subject: 'Save', body: '', files: [],
};
const ACTION: SessionAuditAction = {
  execution_id: 'e1', action: 'gmail.send_email', connector_id: null, status: 'ok', risk: null, acted_by: null,
  acted_by_email: null, resolved_by: null, resolved_by_email: null, result_summary: null, at: HOURS_AGO(3), resolved_at: null,
};
const PENDING: SessionAuditAction = { ...ACTION, execution_id: 'e2', status: 'pending_approval' };
const EVENT = { event_id: 'ev1', action: 'session.started', source: 'api', occurred_at: HOURS_AGO(3) };
const WORK: ApiReviewWork = {
  revision: 1, files: [{ path: 'clip.mp4', ref: 'b'.repeat(40) }], reviewer_id: 'u1', can_act: true, next: '',
  events: [{ id: '1', revision: 1, kind: 'submitted', at: HOURS_AGO(3), actor_id: 'u1', files: [{ path: 'clip.mp4', ref: 'b'.repeat(40) }] }],
};

const ASK: SessionAsk = {
  id: 'question:q1', kind: 'question', session_id: 's1', surface_session_id: 's1', request_id: 'q1',
  session_title: null, title: 'Which report?', asked_at: HOURS_AGO(3), expires_at: null,
  question: { questions: [{ question: 'Which report?', header: 'Report', options: [] }] },
};
const FAILED_BUILD: NonNullable<ProjectSandboxHealth['latest_failure']> = {
  build_id: 'b1', slug: 'default', template_slug: 'default', snapshot_name: 'snap', content_hash: 'hash', status: 'failed',
  error: null, error_category: null, fixable_by_agent: false, source: 'manual', started_at: HOURS_AGO(4), finished_at: HOURS_AGO(3),
};
const SANDBOX: ProjectSandboxHealth = {
  primary_slug: 'default', primary_template: null, ready: false, building: false, latest_build: FAILED_BUILD, latest_failure: FAILED_BUILD,
  status: {
    state: 'blocked', snapshot_name: 'snap', current_failure: FAILED_BUILD, stale_failure: null, stale_reason: null,
    ready_providers: [], building_providers: [], failed_providers: ['platinum'], fix_with_agent_available: false,
  },
};
/** A schedule that never ran. */
const TRIGGER: ProjectTrigger = {
  slug: 'triage', path: 'kortix.yaml#triggers.triage', name: 'Inbox triage', type: 'cron', agent: 'default', model: null, enabled: true,
  cron: '0 */10 * * * *', run_at: null, timezone: 'UTC', secret_env: null, run: null, mode: null, interval_seconds: null,
  expect_event_within_seconds: null, prompt_template: 'Triage the inbox', session_mode: 'reuse', session_id: null, session_key: null,
  filter: null, session_access: { mode: 'private', memberIds: [], groupIds: [] }, last_fired_at: null, last_status: null, last_error: null,
  last_attempt_at: null, webhook_url: null, event: null,
};

const query = <T,>(data: T) => ({ data, isLoading: false, isError: false, error: null, refetch: () => undefined });
const sessions = {
  ...query({ pages: [{ items: [SESSION], next_cursor: null }] }),
  sessions: [SESSION], hasNextPage: false, isPlaceholderData: false, isScanning: false,
};
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: (_: string, flag: string) => ({ enabled: flag === 'session_groups', isLoading: false }),
  useProjectSessions: () => sessions,
  useWorkspaceSessions: () => sessions,
  useWorkspaceSessionGroups: () => query([SPACE]),
  useWorkspaceMemoryPages: () => query([]),
  useVisibleAgents: () => [],
  useCans: (_: unknown, actions: readonly string[]) => Object.fromEntries(actions.map((action) => [action, { allowed: true, reason: null, isLoading: false, isError: false }])),
  useSessionAsks: () => query({ asks: [ASK], total: 1 }),
}));
mock.module('../session/composer/composer-chat-input', () => ({ ComposerChatInput: () => null }));
const changeRequests = await import('../files/project/hooks/use-change-requests');
mock.module('../files/project/hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequest: () => query({ change_request: CHANGE_REQUEST }),
  useChangeRequestPages: () => query({ pages: [{ change_requests: [
    CHANGE_REQUEST,
    { ...CHANGE_REQUEST, cr_id: 'cr2', status: 'merged', merged_at: HOURS_AGO(2) },
    { ...CHANGE_REQUEST, cr_id: 'cr3', status: 'closed', closed_at: HOURS_AGO(1) },
  ] }] }),
}));
const commits = await import('../files/project/hooks/use-commits');
mock.module('../files/project/hooks/use-commits', () => ({
  ...commits,
  useCommits: () => query({ commits: [COMMIT], hasMore: false }),
  useCommit: () => query(COMMIT),
}));
const explorer = await import('../files/project/explorer-source');
mock.module('../files/project/explorer-source', () => ({
  ...explorer,
  useFileExplorerSource: () => ({
    useFileHistory: () => query({ hasMore: false, commits: [{
      hash: COMMIT.hash, shortHash: 'aaaaaaa', author: 'Ada', authorEmail: '', date: HOURS_AGO(3),
      timestamp: Date.parse(HOURS_AGO(3)), subject: 'Save', body: '',
    }] }),
  }),
}));

const { IntlTestProvider } = await import('../test-utils/intl');
const { SidebarProvider } = await import('../primitives/sidebar');
const { TooltipProvider } = await import('../primitives/tooltip');
const { SessionsBoard } = await import('./sessions/sessions-board');
const { SpacesPage } = await import('./session-spaces/spaces-page');
const { SpaceDetailPage } = await import('./session-spaces/space-detail-page');
const { SpaceMemoryPane } = await import('./session-spaces/space-memory-pane');
const { ChangeRequestDetailDialog } = await import('../files/project/components/change-request-detail-dialog');
const { ChangeRequestsPanel } = await import('../files/project/components/change-requests-panel');
const { CheckpointsPanel } = await import('../files/project/components/checkpoints-panel');
const { CheckpointDetailDialog } = await import('../files/project/components/checkpoint-detail-dialog');
const { FileHistoryPopoverContent } = await import('../files/project/components/file-history-popover');
const { SessionTurnMeta } = await import('../session/thread/session-turn-meta');
const { MentionMenuHost } = await import('../session/composer/menus/mention-menu');
const { MessageTimeLabel } = await import('../session/turn/message-time-label');
const { SessionAuditPanel } = await import('../session/panel/session-audit-panel');
const { sessionAuditKey } = await import('../session/panel/session-audit-shared');
const { SessionPendingApprovalsIndicator } = await import('../session/header/session-pending-approvals-indicator');
const { SessionApprovalNotice } = await import('../session/prompts/session-approval-prompt');
const { AskDeck } = await import('../session/prompts/ask-deck');
const { SessionMetadataList } = await import('../session/tool/shared/session-helpers');
const { ScheduleDetailSheet } = await import('../customize/triggers/schedule/schedule-detail-sheet');
const { WorkspaceAlerts } = await import('./sidebar/footer/workspace-alerts');
const { SANDBOX_HEALTH_QUERY_KEY } = await import('./sidebar/footer/sandbox-health');
const { SessionIdsProvider } = await import('../providers/session-ids');
const { MOCK_ITEMS } = await import('./review/mock-data');
const { ReviewCenter } = await import('./review/review-center');
const { ReviewDetail } = await import('./review/review-detail');
const { ReviewSwipeDeck } = await import('./review/review-swipe-deck');
const { WorkReview } = await import('./review/work-review');

const [CHANGE, OUTPUT, APPROVAL] = (['change', 'output', 'approval'] as const).map((kind) => {
  const item = MOCK_ITEMS.find((candidate) => candidate.kind === kind);
  if (!item) throw new Error(`no mock ${kind} item`);
  return { ...item, createdAt: HOURS_AGO(3) };
});

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

const MESSAGES = { en: undefined, de: deMessages, fr: frMessages };
async function textOf(node: ReactNode, locale: keyof typeof MESSAGES) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(sessionAuditKey('p1', 's1'), { actions: [ACTION, PENDING] });
  client.setQueryData(['session-audit-timeline', 'p1', 's1'], { pages: [{ events: [] }], pageParams: [undefined] });
  client.setQueryData(SANDBOX_HEALTH_QUERY_KEY('p1'), SANDBOX);
  client.setQueryData(sessionAuditKey('p1', 's2'), { actions: [] });
  client.setQueryData(['session-audit-timeline', 'p1', 's2'], { pages: [{ events: [EVENT] }], pageParams: [undefined] });
  await act(async () => root?.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider locale={locale} messages={MESSAGES[locale]}>
        <TooltipProvider><SidebarProvider>{node}</SidebarProvider></TooltipProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await act(async () => document.querySelector<HTMLElement>('[data-testid="session-turn-meta-trigger"], [data-testid="approvals"] button, [data-testid="sandbox"] button')?.click());
  const details = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [aria-expanded="false"]')].find((el) => el.textContent === 'Details');
  await act(async () => details?.click());
  return document.body.textContent;
}

describe('ages follow the reader language', () => {
  const surfaces: Array<[name: string, node: () => ReactNode, english: string, german: string]> = [
    ['Sessions Board', () => <SessionsBoard projectId="p1" />, '3h', '3 Std.'],
    ['Spaces list', () => <SpacesPage projectId="p1" />, '3 hours ago', 'vor 3 Stunden'],
    ['Space session history', () => <SpaceDetailPage projectId="p1" groupId="g1" />, '3 hours ago', 'vor 3 Stunden'],
    ['Space memory', () => <SpaceMemoryPane projectId="p1" space={SPACE} />, 'Updated about 3 hours ago', 'Aktualisiert vor 3 Stunden'],
    ['change request dialog', () => <ChangeRequestDetailDialog crId="cr1" onClose={() => undefined} />, 'Proposed 3 hours ago', 'vor 3 Stunden vorgeschlagen'],
    ['turn details', () => <SessionTurnMeta endedAt={Date.parse(HOURS_AGO(3))} durationMs={null} cost={null} />, '3 hours ago', 'vor 3 Stunden'],
    ['message time', () => <MessageTimeLabel timestamp={Date.parse(HOURS_AGO(3))} />, '3 hours ago', 'vor 3 Stunden'],
    ['@ menu', () => (
      <MentionMenuHost query="sessions:" agents={[]} sessions={[]} currentSessionId={undefined} drive={null} projectId="p1" now={Date.now()}
        selectedIndex={0} onSelect={() => undefined} onRowsChange={() => undefined} />
    ), '3h ago', 'vor 3 Std.'],
    ['session audit panel', () => <SessionAuditPanel projectId="p1" projectSessionId="s1" />, 'agent · 3h ago', 'agent · vor 3 Std.'],
    ['session audit timeline', () => <SessionAuditPanel projectId="p1" projectSessionId="s2" />, 'api · 3h ago', 'api · vor 3 Std.'],
    ['pending approvals', () => (
      <SessionIdsProvider projectId="p1" sessionId="s1">
        <div data-testid="approvals"><SessionPendingApprovalsIndicator sessionId="s1" /></div>
      </SessionIdsProvider>
    ), 'agent · 3h ago', 'agent · vor 3 Std.'],
    ['approval prompt', () => (
      <SessionApprovalNotice rows={[{ action: PENDING, decision: null }]} current={null} busy={{}} onSelect={() => undefined} onDecide={() => undefined} />
    ), '3h ago', 'vor 3 Std.'],
    ['proposed changes list', () => <ChangeRequestsPanel open onClose={() => undefined} />, 'Proposed 3h ago', 'vor 3 Std. vorgeschlagen'],
    ['applied change', () => <ChangeRequestsPanel open onClose={() => undefined} />, 'Applied 2h ago', 'vor 2 Std. angewendet'],
    ['dismissed change', () => <ChangeRequestsPanel open onClose={() => undefined} />, 'Dismissed 1h ago', 'vor 1 Std. verworfen'],
    ['checkpoints list', () => <CheckpointsPanel open onClose={() => undefined} />, '3h ago', 'vor 3 Std.'],
    ['proposed changes heading', () => <ChangeRequestsPanel open onClose={() => undefined} />, 'Today', 'Heute'],
    ['checkpoints heading', () => <CheckpointsPanel open onClose={() => undefined} />, 'Today', 'Heute'],
    ['checkpoint dialog', () => <CheckpointDetailDialog sha={COMMIT.hash} onClose={() => undefined} />, '3h ago', 'vor 3 Std.'],
    ['file history', () => <FileHistoryPopoverContent filePath="a.md" onClose={() => undefined} />, '3h ago', 'vor 3 Std.'],
    ['review list', () => <ReviewCenter initialItems={[OUTPUT]} />, '3h', '3 Std.'],
    ['approval expiry', () => <ReviewCenter initialItems={[{ ...APPROVAL, expiresAt: HOURS_AGO(-4) }]} />, 'Expires in 3h', 'Läuft in 3 Std. ab'],
    ['ask deck', () => <AskDeck projectId="p1" />, 'Asked 3h ago', 'Gefragt vor 3 Std.'],
    ['session list in a tool result', () => (
      <SessionMetadataList sessions={[{ id: 's1', slug: 's1', title: 'Report', time: { created: Date.parse(HOURS_AGO(3)), updated: Date.parse(HOURS_AGO(3)) } }]} />
    ), '3h ago', 'vor 3 Std.'],
    ['sandbox build alert', () => <div data-testid="sandbox"><WorkspaceAlerts projectId="p1" /></div>, '3h ago', 'vor 3 Std.'],
    ['schedule that never ran', () => (
      <ScheduleDetailSheet projectId="p1" trigger={TRIGGER} controls={{ canCreate: true, canFire: true, canUpdate: true, canDelete: true }} eventsEnabled={false} open initialTab="settings"
        onOpenChange={() => undefined} onRun={() => undefined} running={false} onDelete={() => undefined} onMutated={() => undefined} />
    ), 'Last runNever', 'Letzter LaufNie'],
    ['review swipe card', () => <ReviewSwipeDeck items={[OUTPUT]} allows={() => true} onDecide={() => undefined} onOpen={() => undefined} />, '3h', '3 Std.'],
    ['review detail', () => <ReviewDetail item={CHANGE} actions={{ resolve: () => undefined, decideAction: () => undefined, connected: true, allows: () => true }} onBack={() => undefined} onResolved={() => undefined} />, '3h ago', 'vor 3 Std.'],
    ['work review', () => (
      <WorkReview projectId="p1" work={WORK} onPrev={() => undefined} onNext={() => undefined}
        item={{ ...OUTPUT, kind: 'output', detail: { work: WORK, artifactKind: 'page', artifactLabel: 'Clip', note: '' } }} />
    ), '3h ago', 'vor 3 Std.'],
  ];
  test.each(surfaces)('German: %s', async (_name, node, _english, german) => {
    expect(await textOf(node(), 'de')).toContain(german);
  });
  test.each(surfaces)('English: %s', async (_name, node, english) => {
    expect(await textOf(node(), 'en')).toContain(english);
  });
  // Intl's French age brings its own "il y a", so the sentence around it has no "à".
  test('French: change request dialog', async () => {
    expect(await textOf(<ChangeRequestDetailDialog crId="cr1" onClose={() => undefined} />, 'fr')).toContain('Proposé il y a 3 heures');
  });
});
