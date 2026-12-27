'use client';

import type { BotChat, NeedsYouItem } from '@kortix/sdk';
import { qk, useNeedsYou, useSession, useSessionAsks } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { useTranslations } from '../../i18n';
import { ProjectScope } from '../../internal/project-scope';
import { Button } from '../../primitives/button';
import { UiLink as Link } from '../../providers/ui-provider';
import { sessionAuditKey, useSessionAudit } from '../../session/panel/session-audit-shared';
import { NeedsInputStatus, type NeedsInputAsk } from '../../session/prompts/needs-input-status';
import { SessionAccessPrompt } from '../../session/prompts/session-access-prompt';
import { askLeft, followDecision } from './bot-ask-follow';
import { auditMissesApproval, botAskPlan, type BotAskPlan, type BotSessionAsk } from './bot-ask-plan';
import { BotAsks, useBotAsk } from './bot-asks';
import { needsYouHref } from './bot-needs-you-section';

/** What waits on the person for one Agent, sorted by where it is answered (`botAskPlan`). `drawnSessionId`: the chat draws that session's asks itself. */
export function useBotAskPlan(projectId: string, botId: string, workers: BotChat['workers'], drawnSessionId: string | null = null): BotAskPlan {
  const items = useNeedsYou(projectId, { bot: botId }).data?.items;
  const asks = useSessionAsks(projectId).data?.asks;
  const plan = useMemo(
    () =>
      botAskPlan({
        botId,
        items: items ?? [],
        asks,
        roots: new Map((workers ?? []).map((worker) => [worker.session_id, worker.thread_root_id])),
        drawnSessionId,
      }),
    [botId, items, asks, workers, drawnSessionId],
  );
  // The two lists poll apart: an access request the feed names first is read now, once, not on the next poll.
  const queryClient = useQueryClient();
  const asked = useRef(new Set<string>());
  const loaded = asks !== undefined;
  useEffect(() => {
    const fresh = plan.missing.filter((id) => !asked.current.has(id));
    if (!loaded || fresh.length === 0) return;
    for (const id of fresh) asked.current.add(id);
    void queryClient.invalidateQueries({ queryKey: qk.project.asks(projectId) });
  }, [loaded, plan.missing, projectId, queryClient]);
  // An ask that left (decided here or elsewhere) leaves the Agent's row and header counts now too.
  // Only this Agent's asks count, and only against a list that was read: moving between Agents decides nothing.
  const openIds = useMemo(() => items?.map((item) => item.id), [items]);
  const lastOpen = useRef<{ chat: string; ids: readonly string[] } | null>(null);
  const stopFollowing = useRef<(() => void) | null>(null);
  useEffect(() => () => stopFollowing.current?.(), [projectId, botId]);
  useEffect(() => {
    if (!openIds) return;
    const chat = `${projectId}/${botId}`;
    const before = lastOpen.current;
    lastOpen.current = { chat, ids: openIds };
    if (before?.chat !== chat || !askLeft(before.ids, openIds)) return;
    void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    void queryClient.invalidateQueries({ queryKey: [...qk.project.bots(projectId), 'bot'] });
    // The Agent goes on from the decision: its words come with no message from the person before them.
    stopFollowing.current?.();
    stopFollowing.current = followDecision(queryClient, projectId, botId);
  }, [openIds, botId, projectId, queryClient]);
  return plan;
}

/** The status words of an ask that a session's card draws. */
export function askKindOf(item: Pick<NeedsYouItem, 'kind'>): NeedsInputAsk {
  return item.kind === 'permission' || item.kind === 'approval' ? item.kind : 'question';
}

/**
 * What the Agent waits on, at the end of its chat, each with the card the
 * session page and Review draw, answered in place. One card at a time: the
 * next one follows the answer. Only work that needs its own page (a review, a
 * goal) is a link.
 */
export function BotAskCards({ projectId, plan }: { projectId: string; plan: BotAskPlan }) {
  const ask = plan.sessions[0] ?? null;
  return (
    <>
      {ask ? (
        // The approval card reads the session it belongs to from the scope.
        <ProjectScope projectId={projectId} sessionId={ask.sessionId}>
          <SessionAskCard key={ask.sessionId} projectId={projectId} ask={ask} />
        </ProjectScope>
      ) : null}
      {/* Always mounted: it keeps the card in place while its decision runs. */}
      <div className="w-full empty:hidden">
        <SessionAccessPrompt projectId={projectId} asks={ask ? [] : plan.access} />
      </div>
      <AsksOnPages projectId={projectId} items={plan.pages} />
    </>
  );
}

/**
 * The ask of one session. A thread's worker is live, so its answer goes to its
 * runtime. Any other session stays asleep: its ask is parked, and the asks API
 * wakes it with the answer.
 */
function SessionAskCard({ projectId, ask }: { projectId: string; ask: BotSessionAsk }) {
  const session = useSession(projectId, ask.sessionId, { enabled: ask.root !== null });
  const state = useBotAsk(session);
  // A reviewer may decide a connector approval without access to its session: the card has nothing to read, Review has.
  // `poll`: no other part of this page keeps the session's audit fresh.
  const audit = useSessionAudit(projectId, ask.sessionId, { poll: true, silent: true });
  const unreadable = audit.isError && ask.item.kind === 'approval';
  // A session asks more than once: the audit read for its last approval does not hold the next one.
  const queryClient = useQueryClient();
  const missesApproval = auditMissesApproval(ask.item, audit.data?.actions);
  useEffect(() => {
    if (missesApproval) void queryClient.invalidateQueries({ queryKey: sessionAuditKey(projectId, ask.sessionId) });
  }, [missesApproval, ask.item.id, ask.sessionId, projectId, queryClient]);
  if (unreadable) return <AsksOnPages projectId={projectId} items={[ask.item]} />;
  return <BotAsks session={session} ask={state} />;
}

/** Rows the card shows; the rest wait behind their count. */
const PAGE_ASKS_MAX = 3;

/** What needs its own page (a goal, an access request with no session): each by its own title, in the card every ask uses. */
function AsksOnPages({ projectId, items }: { projectId: string; items: readonly NeedsYouItem[] }) {
  const t = useTranslations('botPage');
  const asks = items.flatMap((item) => {
    const href = item.href.startsWith('/bot/') ? null : needsYouHref(projectId, item);
    return href ? [{ id: item.id, title: item.title, href }] : [];
  });
  if (asks.length === 0) return null;
  const more = asks.length - PAGE_ASKS_MAX;
  return (
    <section aria-label={t('chat.waitsElsewhere', { count: asks.length })} className="w-full">
      <NeedsInputStatus />
      <ul className="bg-background divide-y overflow-hidden rounded-xl border">
        {asks.slice(0, PAGE_ASKS_MAX).map((item) => (
          <li key={item.id} className="flex items-center gap-3 py-2 pr-2 pl-4">
            <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
            <Button asChild variant="ghost">
              <Link data-agent-links="waits" href={item.href}>
                {t('chat.openAsk')}
              </Link>
            </Button>
          </li>
        ))}
        {more > 0 ? <li className="text-muted-foreground px-4 py-2 text-xs tabular-nums">+{more}</li> : null}
      </ul>
    </section>
  );
}
