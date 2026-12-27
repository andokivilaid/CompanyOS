'use client';

/**
 * The asks deck: everything an agent waits on a person for, one card at a time.
 *
 * An ask never holds its session (the runtime parks it), so this deck is the
 * one place a person catches up: agent questions, tool calls the permission
 * policy sent to them, the connectors and secrets My Kortix asks to give a
 * colleague, across every session they may decide. Connector approvals keep
 * their full parameter review in the inbox list below the deck. Each card
 * shows what is asked, who asked and the exact command, call or access list.
 * A question is the session's own card: pick or type an answer, Submit or
 * Skip it (the agent decides); Next moves it to the back. A permission or
 * access card is Yes / No; Skip moves it to the back.
 *
 * Keyboard: S moves the card to the back; on a Yes / No card → or Y yes, ← or
 * N no. An ask opened from the Review list leaves ← → to that list, which
 * steps through its items with them: there only Y and N decide.
 * Touch, on a Yes / No card: swipe right yes, left no. A decision waits
 * `UNDO_MS` before it is sent, so Undo takes it back; leaving the page sends
 * what waits.
 */

import { resolveApproval, type SessionAsk } from '@kortix/sdk';
import { qk, useAnswerSessionAsk, useSessionAsks } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckIcon, LinkBreakIcon, ShieldWarningIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { agentDisplayName } from '@kortix/shared';
import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { timeAgo } from '../../internal/lib/relative-time';
import { reviewItemLink, uiRoutes } from '../../lib/routes';
import { CopyButton } from '../../markdown/copy-button';
import { cn } from '../../internal/lib/utils';
import { foreignDialogOpen, hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { Kbd } from '../../primitives/kbd';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, undoToast } from '../../primitives/toast';
import type { PermissionRequest, QuestionRequest } from '../../internal/session-types';
import { askPreview } from './ask-preview';
import { AskFiles } from './ask-files';
import { ASK_DECK_TRAY_CLASS, DECK_KINDS, deckOrder } from './ask-deck-model';
import { QuestionPrompt } from '../../session/prompts/question-prompt';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';
import { SessionAccessNotice, SessionGrantNotice } from '../../session/prompts/session-access-prompt';
export { DECK_KINDS, deckOrder } from './ask-deck-model';

/** How long a decision waits for Undo before it is sent. */
const UNDO_MS = 5_000;
/** How far a card moves before a swipe decides it. */
const SWIPE_PX = 96;

type Verdict = 'yes' | 'no' | 'always';

interface Staged {
  ask: SessionAsk;
  verdict: Verdict;
  answers?: string[][];
  timer: ReturnType<typeof setTimeout>;
}

export function AskDeck({
  projectId,
  onOpenSession,
  empty,
  paused = false,
  keysOff = false,
  selectedAskId,
  visibleAskIds,
  onClearSelection,
  onHiddenAskIdsChange,
  onCurrentAskChange,
}: {
  projectId: string;
  selectedAskId?: string | null;
  /** A host with its own queue supplies the visible IDs in display order. */
  visibleAskIds?: readonly string[];
  onClearSelection?: () => void;
  onHiddenAskIdsChange?: (ids: ReadonlySet<string>) => void;
  onCurrentAskChange?: (id: string | null) => void;
  /** The host shows something else over the deck: it draws nothing and its
   *  keys answer nothing, but stays mounted so staged answers keep Undo. */
  paused?: boolean;
  /** The host's own keys are in charge (its list is in select mode): the card stays, its keys answer nothing. */
  keysOff?: boolean;
  onOpenSession?: (sessionId: string) => void;
  /** Drawn once no card is left, in place of the deck's own "Nothing waits on
   *  you" (a host that shows other waiting items beside the deck). */
  empty?: ReactNode;
}) {
  const t = useTranslations('hardcodedUi.askDeck');
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch } = useSessionAsks(projectId);
  const answer = useAnswerSessionAsk(projectId);
  const [skipped, setSkipped] = useState<string[]>([]);
  const staged = useRef(new Map<string, Staged>());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    onHiddenAskIdsChange?.(hidden);
  }, [hidden, onHiddenAskIdsChange]);

  // Connector approvals keep the full parameter review in the inbox list below.
  const deck = useMemo(
    () => deckOrder((data?.asks ?? []).filter((ask) => DECK_KINDS.has(ask.kind)), skipped, hidden, visibleAskIds),
    [data, skipped, hidden, visibleAskIds],
  );
  // The linked ask decided here, while the host clears its link
  // (`onClearSelection`): the deck moves on to the next card meanwhile. Only
  // until the link changes: the same link opened again later is gone like
  // any other.
  const [leaving, setLeaving] = useState<string | null>(null);
  if (leaving !== null && leaving !== selectedAskId) setLeaving(null);
  // A Review link names one exact ask. Once that ask is answered elsewhere,
  // expired or out of the viewer's reach, say so: never draw another ask in
  // its place.
  const linkGone = Boolean(selectedAskId && selectedAskId !== leaving && !deck.some((ask) => ask.id === selectedAskId));
  const current = linkGone ? null : (deck.find((ask) => ask.id === selectedAskId) ?? deck[0] ?? null);
  // A host that serves no Review page offers no link.
  const reviewPath = uiRoutes().review?.(projectId) ?? null;
  useEffect(() => {
    onCurrentAskChange?.(paused ? null : current?.id ?? null);
  }, [current?.id, paused, onCurrentAskChange]);

  const send = useCallback(
    async (entry: Staged) => {
      staged.current.delete(entry.ask.id);
      try {
        if (entry.ask.kind === 'approval') {
          await resolveApproval(projectId, entry.ask.request_id, entry.verdict === 'no' ? 'deny' : 'approve');
          await queryClient.invalidateQueries({ queryKey: qk.project.asks(projectId) });
          await queryClient.invalidateQueries({ queryKey: qk.project.reviewItemsScope(projectId) });
        } else if (entry.ask.kind === 'question') {
          await answer.mutateAsync({
            askId: entry.ask.id,
            answer: entry.verdict === 'no' || !entry.answers ? { dismiss: true } : { answers: entry.answers },
          });
        } else if (entry.ask.kind === 'access' || entry.ask.kind === 'grant') {
          await answer.mutateAsync({
            askId: entry.ask.id,
            answer: { decision: entry.verdict === 'no' ? 'deny' : 'allow' },
          });
        } else if (entry.ask.kind === 'permission') {
          await answer.mutateAsync({
            askId: entry.ask.id,
            answer: { reply: entry.verdict === 'no' ? 'reject' : entry.verdict === 'always' ? 'always' : 'once' },
          });
        }
      } catch (err) {
        errorToast(err instanceof Error ? err.message : t('failed'));
        setHidden((prev) => {
          const next = new Set(prev);
          next.delete(entry.ask.id);
          return next;
        });
      }
    },
    [answer, projectId, queryClient, t],
  );

  // The latest `send`, for timers and the unmount flush: `send` changes every
  // render (the mutation object does), and an effect keyed on it would flush
  // every staged decision on the next render, before its Undo window.
  const sendRef = useRef(send);
  useLayoutEffect(() => {
    sendRef.current = send;
  });

  // Leaving the deck sends every decision that still waits for its Undo window.
  useEffect(() => {
    const pending = staged.current;
    return () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        void sendRef.current(entry);
      }
    };
  }, []);

  const decide = useCallback(
    (ask: SessionAsk, verdict: Verdict, answers?: string[][]) => {
      setHidden((prev) => new Set(prev).add(ask.id));
      const entry: Staged = { ask, verdict, answers, timer: setTimeout(() => void sendRef.current(entry), UNDO_MS) };
      staged.current.set(ask.id, entry);
      const message =
        ask.kind === 'question'
          ? t(verdict === 'no' ? 'dismissed' : 'answered')
          : t(verdict === 'no' ? 'denied' : ask.kind === 'access' ? 'allowed' : 'approved');
      undoToast(message, {
        duration: UNDO_MS,
        undoLabel: t('undo'),
        onUndo: () => {
          const waiting = staged.current.get(ask.id);
          if (!waiting) return;
          clearTimeout(waiting.timer);
          staged.current.delete(ask.id);
          setHidden((prev) => {
            const next = new Set(prev);
            next.delete(ask.id);
            return next;
          });
        },
      });
    },
    [t],
  );

  const skip = useCallback((ask: SessionAsk) => setSkipped((prev) => [...prev.filter((id) => id !== ask.id), ask.id]), []);

  if (paused) return null;
  if (isLoading) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (isError) {
    return (
      <EmptyState
        icon={ShieldWarningIcon}
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void refetch()}>
            {t('retry')}
          </Button>
        }
      />
    );
  }
  if (linkGone) {
    return (
      <EmptyState
        icon={LinkBreakIcon}
        title={t('unavailableTitle')}
        description={t('unavailableDescription')}
        action={
          onClearSelection ? (
            <Button variant="outline" onClick={onClearSelection}>
              {t('showAll')}
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (!current) {
    if (empty !== undefined) return empty;
    return <EmptyState icon={CheckIcon} title={t('emptyTitle')} description={t('emptyDescription')} />;
  }
  // Opened from the host's list: ← → step through that list, so they never decide here.
  const arrows = !selectedAskId;
  return (
    <section aria-label={t('label')} className="flex w-full flex-col gap-3">
      <div className="text-muted-foreground flex items-center justify-between text-xs">
        <span>{t('remaining', { count: deck.length })}</span>
        {current.kind === 'question' ? null : (
          <span className="hidden items-center gap-2 sm:flex">
            <Kbd>{arrows ? '←' : 'N'}</Kbd> {t('no')} <Kbd>{arrows ? '→' : 'Y'}</Kbd> {t('yes')} <Kbd>S</Kbd> {t('skip')}
          </span>
        )}
      </div>
      <AskCard
        key={current.id}
        projectId={projectId}
        ask={current}
        arrows={arrows}
        keysOff={keysOff}
        onDecide={(verdict, answers) => {
          if (onClearSelection && current.id === selectedAskId) setLeaving(current.id);
          onClearSelection?.();
          decide(current, verdict, answers);
        }}
        onSkip={() => {
          onClearSelection?.();
          skip(current);
        }}
        onOpenSession={onOpenSession}
        link={reviewPath ? reviewItemLink(reviewPath, current.id) : null}
      />
    </section>
  );
}

/**
 * One ask, drawn exactly as the session draws it: the session's own
 * `QuestionPrompt` (its answer row and Skip / Submit footer inside the card),
 * `SessionPermissionPrompt` or `SessionAccessNotice`. Only the context row
 * under it (where it was asked, Skip) is the deck's own. A question needs a
 * chosen answer, so only a yes/no card takes the swipe and the yes/no keys.
 */
function AskCard({
  projectId,
  ask,
  arrows,
  keysOff,
  onDecide,
  onSkip,
  onOpenSession,
  link,
}: {
  projectId: string;
  ask: SessionAsk;
  /** ← → decide too, beside Y and N. */
  arrows: boolean;
  keysOff: boolean;
  onDecide: (verdict: Verdict, answers?: string[][]) => void;
  onSkip: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** The ask's Review link, to pass to whoever decides it; null when the host has no Review page. */
  link: string | null;
}) {
  const t = useTranslations('hardcodedUi.askDeck');
  const locale = useLocale();
  const tCommon = useTranslations('common');
  const [drag, setDrag] = useState(0);
  const dragStart = useRef<number | null>(null);
  const card = useRef<HTMLElement>(null);

  const question = useMemo<QuestionRequest | null>(
    () =>
      ask.kind === 'question' && ask.question
        ? { id: ask.request_id, sessionID: ask.session_id, questions: ask.question.questions as QuestionRequest['questions'] }
        : null,
    [ask],
  );
  const permission = useMemo<PermissionRequest | null>(
    () =>
      ask.kind === 'permission' && ask.permission
        ? {
            id: ask.request_id,
            sessionID: ask.session_id,
            permission: ask.permission.permission,
            patterns: ask.permission.patterns,
            metadata: ask.permission.args && typeof ask.permission.args === 'object' ? (ask.permission.args as Record<string, unknown>) : {},
            always: ['*'],
          }
        : null,
    [ask],
  );

  const access = ask.kind === 'access' && ask.access ? ask : null;
  const grant = ask.kind === 'grant' && ask.grant ? ask.grant : null;
  const yesNo = Boolean(permission || access || grant);

  useEffect(() => {
    if (keysOff) return;
    const onKey = (event: KeyboardEvent) => {
      // A held key decides one card, never the ones behind it.
      if (event.repeat || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'VIDEO' || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      // An open menu or dialog owns its keys.
      if (hasOpenFloatingLayer() || foreignDialogOpen(card.current)) return;
      const key = event.key.toLowerCase();
      if (key === 's') onSkip();
      else if (!yesNo) return;
      else if ((arrows && key === 'arrowright') || key === 'y') onDecide('yes');
      else if ((arrows && key === 'arrowleft') || key === 'n') onDecide('no');
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [yesNo, arrows, keysOff, onDecide, onSkip]);

  const onPointerDown = (event: ReactPointerEvent) => {
    if (yesNo && event.pointerType === 'touch') dragStart.current = event.clientX;
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    if (dragStart.current !== null) setDrag(event.clientX - dragStart.current);
  };
  const onPointerUp = () => {
    if (dragStart.current === null) return;
    dragStart.current = null;
    if (drag > SWIPE_PX) onDecide('yes');
    else if (drag < -SWIPE_PX) onDecide('no');
    setDrag(0);
  };

  const fromWorker = ask.session_id !== ask.surface_session_id;

  return (
    <article
      ref={card}
      className={cn(ASK_DECK_TRAY_CLASS, 'touch-pan-y transition-transform duration-fast ease-out')}
      style={drag ? { transform: `translateX(${drag}px) rotate(${drag / 40}deg)` } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        dragStart.current = null;
        setDrag(0);
      }}
    >
      {/* The docked ask and the context row under it share the session's muted tray. */}
      <div className="flex w-full flex-col">
        {question ? (
          <QuestionPrompt
            key={question.id}
            request={question}
            renderPreview={(file) => askPreview(projectId, file)}
            renderFiles={(files) => <AskFiles projectId={projectId} files={files} />}
            onReply={(_id, answers) => onDecide('yes', answers)}
            onReject={() => onDecide('no')}
          />
        ) : permission ? (
          <SessionPermissionPrompt
            sessionId={ask.session_id}
            permissions={[permission]}
            sessionControls={false}
            onReply={async (_id, reply) => onDecide(reply === 'reject' ? 'no' : reply === 'always' ? 'always' : 'yes')}
          />
        ) : access ? (
          // The deck stages the decision behind Undo, so no request runs while the card shows.
          <SessionAccessNotice
            asks={[access]}
            current={access.id}
            deciding={null}
            onSelect={() => undefined}
            onDecide={(_ask, decision) => onDecide(decision === 'allow' ? 'yes' : 'no')}
          />
        ) : grant ? (
          <SessionGrantNotice ask={ask} shortcuts onDecide={(decision) => onDecide(decision === 'allow' ? 'yes' : 'no')} />
        ) : null}
      </div>
      <div className="bg-background border-border text-muted-foreground flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-xs">
        {ask.agent_name ? (
          // The agent that asks: its pixel mark and name, before the task it asks from.
          <span className="text-foreground flex shrink-0 items-center gap-1.5">
            <AgentMark slug={ask.agent_name} size={14} />
            {agentDisplayName(ask.agent_name)}
          </span>
        ) : null}
        {ask.session_title ? (
          <button
            type="button"
            className="hover:text-foreground min-w-0 truncate underline-offset-2 hover:underline"
            onClick={() => onOpenSession?.(ask.surface_session_id)}
          >
            {ask.session_title}
          </button>
        ) : null}
        <span className="shrink-0">{t('askedAgo', { time: timeAgo(ask.asked_at, locale) })}</span>
        {fromWorker ? <span className="shrink-0">· {t('fromWorker')}</span> : null}
        {/* A question's own Skip lets the agent decide: this one only moves the card back. */}
        {link ? <CopyButton code={link} label={t('copyLink')} size="sm" hintSide="top" className="text-muted-foreground ml-auto" /> : null}
        <Button variant="ghost" className={cn('text-muted-foreground', !link && 'ml-auto')} onClick={onSkip}>
          {question ? tCommon('next') : t('skip')}
          <Kbd className="ml-1">S</Kbd>
        </Button>
      </div>
    </article>
  );
}
