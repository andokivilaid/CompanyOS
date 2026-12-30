'use client';

import { listReviewItems, type ApiReviewItem, type NeedsYouItem } from '@kortix/sdk';
import { qk, useNeedsYou } from '@kortix/sdk/react';
import { KeyIcon, ListChecksIcon, TargetIcon } from '@phosphor-icons/react';
import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState, type ComponentType, type MouseEvent } from 'react';

import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useLocale, useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { relativeTime } from '../../internal/lib/relative-time';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { reviewItemLink, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { InlineMeta, InlineMetaTime } from '../../primitives/inline-meta';
import { UiLink as Link } from '../../providers/ui-provider';
import { ReviewFileGlyph } from '../review/review-file';
import { ROW_MERGED_GLYPH, ROW_STATUS_GLYPH, ROW_TILE } from '../review/review-meta';
import { useSnoozeLabel } from '../review/snooze-menu';
import { useAgentPanel, usePanelView, type PanelScope } from './agent-panel-context';
import { PanelGroup, PanelListEmpty, PanelListFailed, PanelToolbar, ScopeToggle } from './agent-panel-toolbar';
import { AskOverPage } from './bot-ask-over-page';
import { needsYouHref } from './bot-needs-you-section';
import { ReviewPanelFilter } from './review-panel-filter';
import {
  listedAgents,
  REVIEW_GROUPS,
  reviewMatches,
  reviewOrder,
  reviewRows,
  rowGroup,
  rowStatus,
  useReviewPanelView,
  type PanelReviewKind,
  type PanelReviewRow,
  type ReviewSort,
} from './review-panel-view';
import { TaskRowsSkeleton } from './tasks/task-row';
import { useAgentChangeRequests } from './use-agent-change-requests';

/** The server's largest page; ten of them is the most a list reads. */
const PAGE = 200;
const PAGES = 10;

/** Every review of one Agent, or of all: an order or a date range over the first page alone would be wrong. */
async function readAll(projectId: string, agent: string | null): Promise<ApiReviewItem[]> {
  const rows: ApiReviewItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page += 1) {
    const read = await listReviewItems(projectId, { limit: PAGE, ...(agent ? { agent } : {}), ...(cursor ? { cursor } : {}) });
    rows.push(...read.review_items);
    if (!read.next_cursor) break;
    cursor = read.next_cursor;
  }
  return rows;
}

/** One result for every Agent's read. */
const joinReads = (reads: UseQueryResult<ApiReviewItem[]>[]) => ({
  loading: reads.some((one) => !one.data && !one.isError),
  failed: reads.some((one) => !one.data && one.isError),
  rows: reads.flatMap((one) => one.data ?? []),
});

/**
 * The Review section: everything of this Agent, or of others, that a person
 * reviews or answers. What waits on the person is on top, from the read the
 * sidebar and the tab's count use. A row opens over the page.
 */
export function BotPanelReview() {
  const t = useTranslations('botPage.panel');
  const { projectId, bot, agentName } = useAgentPanel();
  const { scope, needle, set } = usePanelView('review');
  const view = useReviewPanelView(`${projectId}:${bot.bot_id}`);
  const listed = listedAgents(scope, view.agents, agentName);
  const own = listed.length === 1 && listed[0] === agentName;
  const [openAsk, setOpenAsk] = useState<NeedsYouItem | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const client = useQueryClient();
  const listKey = qk.project.reviewItemsScope(projectId);
  // Without review access the list answers 403; what waits on the person still shows.
  const canRead = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_REVIEW_READ);
  const canAct = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_REVIEW_ACT);
  const reads = canRead.allowed || canRead.isError ? (listed.length > 0 ? listed : [null]) : [];
  const read = useQueries({
    queries: reads.map((agent) => ({
      // Under the scope every verdict refreshes.
      queryKey: [...listKey, 'agent-panel', agent],
      queryFn: () => readAll(projectId, agent),
      staleTime: 5_000,
      // A long list is a large answer: it is read again less often.
      refetchInterval: (query: { state: { data?: ApiReviewItem[] } }) => ((query.state.data?.length ?? 0) > 100 ? 60_000 : 15_000),
      refetchIntervalInBackground: false,
    })),
    combine: joinReads,
  });
  const feed = useNeedsYou(projectId, own ? { bot: bot.bot_id } : undefined);
  // Also the ones that change this Agent and that another one opened: the header counts them.
  const changes = useAgentChangeRequests(projectId, bot, own);
  const loading = canRead.isLoading || read.loading || feed.isPending;
  // A feed cut at a page, or with a store that did not answer, proves nothing about what it lacks.
  const asksOnly = !canAct.allowed && !canAct.isLoading && !canAct.isError && !!feed.data && !feed.data.next_cursor && !feed.data.failed_sources?.length;
  const reveal = useLoadReveal(loading);
  const names = listed.join('\n');
  const groups = useMemo(() => {
    const agents = names ? names.split('\n') : [];
    const waits = feed.data?.items ?? [];
    const asks = (own ? [...waits, ...changes.filter((one) => !waits.some((ask) => ask.id === one.id))] : waits).filter((ask) => own || agents.length === 0 || agents.some((name) => name === ask.bot_id || name === ask.agent_name));
    const rows = reviewOrder(
      reviewRows(read.rows, asks, asksOnly).filter((row) => reviewMatches(row, needle, { kinds: view.kinds, statuses: view.statuses, dates: view.dates })),
      view.sort,
      view.direction,
    );
    return REVIEW_GROUPS.map((id) => ({ id, rows: rows.filter((row) => rowGroup(row) === id) })).filter((group) => group.rows.length > 0);
  }, [read.rows, feed.data, changes, asksOnly, own, names, needle, view.kinds, view.statuses, view.dates, view.sort, view.direction]);
  const setScope = (next: PanelScope) => {
    set({ scope: next });
    view.set({ agents: [] });
  };
  const toggle = (id: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const narrowed = view.kinds.length > 0 || view.statuses.length > 0 || view.agents.length > 0 || !!view.dates.from;
  return (
    <>
      <PanelToolbar section="review" search={t('searchReview')} scope={<ScopeToggle section="review" value={view.agents.length > 0 ? 'some' : scope} onChange={setScope} />}>
        <ReviewPanelFilter projectId={projectId} own={agentName} listed={listed} view={view} onScope={setScope} />
      </PanelToolbar>
      {read.failed || (feed.isError && !feed.data) ? (
        <PanelListFailed
          title={t('reviewFailed')}
          onRetry={() => {
            void client.refetchQueries({ queryKey: listKey, type: 'active' });
            void feed.refetch();
          }}
        />
      ) : loading && groups.length === 0 ? (
        <TaskRowsSkeleton label={t('tab.review')} />
      ) : groups.length === 0 ? (
        <PanelListEmpty section="review" narrowed={narrowed} onClear={view.clear}>
          {t('noReview')}
        </PanelListEmpty>
      ) : (
        <div data-agent-links="waits" aria-busy={loading} className={cn('min-h-0 flex-1 overflow-y-auto px-1.5 pb-6', reveal)}>
          {groups.map((group) => (
            <PanelGroup key={group.id} label={t(`reviewStatus.${group.id}`)} count={group.rows.length} open={!folded.has(group.id)} onOpenChange={() => toggle(group.id)}>
              {group.rows.map((row) => (
                <li key={row.id}>
                  <ReviewRow projectId={projectId} row={row} sort={view.sort} onAsk={setOpenAsk} />
                </li>
              ))}
            </PanelGroup>
          ))}
        </div>
      )}
      <AskOverPage projectId={projectId} ask={openAsk} onClose={() => setOpenAsk(null)} />
    </>
  );
}

type Glyph = ComponentType<{ className?: string }>;
const KIND_GLYPH: Record<PanelReviewKind, Glyph> = {
  change: ROW_TILE.change.icon,
  output: ROW_TILE.output.icon,
  approval: ROW_TILE.approval.icon,
  question: ROW_TILE.decision.icon,
  access: KeyIcon,
  goal: TargetIcon,
  task: ListChecksIcon,
};

/** While it is open the icon says what it is, after that how it ended; its colour says where it stands. */
function glyphOf(row: PanelReviewRow): { icon: Glyph; className: string } {
  if (rowGroup(row) !== 'done') return { icon: KIND_GLYPH[row.kind], className: ROW_STATUS_GLYPH[rowStatus(row) === 'needs_you' ? 'needs_you' : 'waiting'].className };
  return row.kind === 'change' && rowStatus(row) === 'approved' ? ROW_MERGED_GLYPH : ROW_STATUS_GLYPH[row.status];
}

/** One review: its state on the icon, its title, then the facts, with the one the list is sorted by among them. */
function ReviewRow({ projectId, row, sort, onAsk }: { projectId: string; row: PanelReviewRow; sort: ReviewSort; onAsk: (ask: NeedsYouItem) => void }) {
  const t = useTranslations('botPage.panel');
  const tFiles = useTranslations('markdownChangeRequestLinks');
  const locale = useLocale();
  const panel = useAgentPanel();
  const snoozeLabel = useSnoozeLabel();
  const glyph = glyphOf(row);
  const status = rowStatus(row);
  const state = row.kind === 'change' && status === 'approved' ? t('reviewStatus.merged') : t(`reviewStatus.${status}`);
  const at = sort === 'updated' ? row.updatedAt : row.createdAt;
  const reviewPath = uiRoutes().review?.(projectId);
  // The link of every row is its own page; a plain click opens it here (`WorkspaceChangeRequest`, the page's own link handler).
  const href = row.ask ? needsYouHref(projectId, row.ask) : reviewPath ? reviewItemLink(reviewPath, row.id) : null;
  const inPlace = row.ask && !/^\/(review|goals|settings)\b/.test(row.ask.href) ? row.ask : null;
  const onClick = (event: MouseEvent) => {
    if (!inPlace || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (inPlace.kind === 'task_ready') panel.open({ key: 'tasks' });
    else onAsk(inPlace);
  };
  const className = 'hover:bg-hover focus-visible:ring-ring duration-fast flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset';
  const body = (
    <>
      <span title={state} className="flex shrink-0">
        {row.file && rowGroup(row) !== 'done' ? <ReviewFileGlyph file={row.file} /> : <glyph.icon className={cn('size-4 shrink-0', glyph.className)} />}
        <span className="sr-only">{state}</span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-foreground truncate text-sm leading-5">{row.title}</span>
        <InlineMeta className="flex-nowrap overflow-hidden leading-4 whitespace-nowrap tabular-nums">
          <span>{row.number === null ? t(`reviewKind.${row.kind}`) : `#${row.number}`}</span>
          {row.snooze ? <span>{snoozeLabel(row.snooze.until)}</span> : null}
          {sort === 'files' && row.files !== null ? <span>{tFiles('files', { count: row.files })}</span> : null}
          <InlineMetaTime date={at}>{relativeTime(at, locale)}</InlineMetaTime>
          {row.sessionTitle ? <span className="truncate">{row.sessionTitle}</span> : null}
        </InlineMeta>
      </span>
    </>
  );
  return href ? (
    <Link href={href} onClick={onClick} className={className}>
      {body}
    </Link>
  ) : (
    <div className={className}>{body}</div>
  );
}
