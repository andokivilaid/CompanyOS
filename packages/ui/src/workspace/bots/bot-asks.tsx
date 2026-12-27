'use client';

import type { SessionAsk } from '@kortix/sdk';
import { qk, useAnswerSessionAsk, useSessionNeedsYou, type UseSessionResult } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from '../../i18n';
import type { PermissionRequest, QuestionRequest } from '../../internal/session-types';
import { cn } from '../../lib/utils';
import { errorToast } from '../../primitives/toast';
import { useSessionAudit } from '../../session/panel/session-audit-shared';
import { useSteerSession } from '../../session/agents/steer-session';
import { askPreview } from '../../session/prompts/ask-preview';
import { AskFiles } from '../../session/prompts/ask-files';
import { NeedsInputStatus } from '../../session/prompts/needs-input-status';
import { QuestionPrompt, type QuestionAction, type QuestionPromptHandle } from '../../session/prompts/question-prompt';
import { SessionAccessPrompt } from '../../session/prompts/session-access-prompt';
import { SessionApprovalPrompt } from '../../session/prompts/session-approval-prompt';
import { approvalNoticeRows } from '../../session/prompts/session-approval-review';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';

/** How long an answered question fades before it leaves the transcript (the session page's value). */
const QUESTION_FADE_MS = 320;

/**
 * What the Bot waits on the person for, shared by the transcript (where the
 * card sits) and the composer (which locks to it). The same model as the
 * session page: the ask is the last item of the conversation, where the reply
 * it waits for would land, and the composer below stays a plain field that
 * asks the Bot about it.
 *
 * The same asks as the session page shows for this session: the runtime's
 * live questions and permissions, and the parked asks of the asks API
 * (`useSessionNeedsYou`), which include those of the Bot's background tasks
 * and colleague-access asks. A parked ask is decided through the asks API.
 */
export interface BotAsk {
  /** The question on screen: the first open one, or the one just answered while it fades. */
  question: QuestionRequest | null;
  /** The question can still be answered (it is in the live or the parked list), and this viewer has not voted on it. */
  questionLive: boolean;
  /** This viewer's vote on the question on screen (a quorum question): its tally, until quorum closes it. Null: no vote. */
  vote: { votes?: number; quorum?: number } | null;
  /** Open questions this viewer voted on while a later question is live: one quiet line keeps them in view. */
  votedWaiting: number;
  /** Record this viewer's vote on a quorum question: the card shows the tally and the composer unlocks. */
  noteVote: (requestId: string, tally: { votes?: number; quorum?: number }) => void;
  questionRef: RefObject<QuestionPromptHandle | null>;
  /** The composer's send label for a multi-step question, or null. */
  actionLabel: string | null;
  canAct: boolean;
  onActionChange: (action: QuestionAction, canAct: boolean) => void;
  /** A connector approval is on screen. */
  approvalShown: boolean;
  setApprovalShown: (shown: boolean) => void;
  /** A colleague-access ask is on screen. */
  accessShown: boolean;
  setAccessShown: (shown: boolean) => void;
  /** Live permissions, then parked ones (`parkedAskId` tells them apart). */
  permissions: PermissionRequest[];
  /** The parked colleague-access and standing-access asks. */
  accessAsks: SessionAsk[];
  /** The asks API id of a parked question or permission, by its request id; undefined for a live one. */
  parkedAskId: (requestId: string) => string | undefined;
  /** Hide a question this view answered or dismissed, while a source still lists it. */
  settleQuestion: (requestId: string) => void;
  /** Show a hidden question again (a dismissal the server refused). */
  unsettleQuestion: (requestId: string) => void;
  /**
   * Hand the composer's clarification to the question. False while another
   * one is in flight: the question declines it, so the text goes straight back
   * to the composer.
   */
  noteClarification: (text: string) => boolean;
  /** Mark a clarification as sending, or done: `BotAsks` calls it around the steer. */
  setClarifying: (sending: boolean) => void;
  /** Give the last clarification back to the composer. */
  restoreClarification: () => void;
  /** Anything the Bot waits on is on screen. */
  waiting: boolean;
}

export function useBotAsk(session: UseSessionResult, options?: { onRestoreDraft?: (text: string) => void }): BotAsk {
  const tQuestion = useTranslations('questionPrompt');
  const { projectId, sessionId } = session;
  const parked = useSessionNeedsYou(projectId, sessionId, { enabled: Boolean(projectId && sessionId) }).asks;
  // A question answered or dismissed here stays hidden: the live list and the asks poll both lag the answer.
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());
  const settleQuestion = useCallback((requestId: string) => setSettled((set) => new Set(set).add(requestId)), []);
  const unsettleQuestion = useCallback(
    (requestId: string) =>
      setSettled((set) => {
        const next = new Set(set);
        next.delete(requestId);
        return next;
      }),
    [],
  );
  // Quorum questions this viewer voted on, with the tally the vote returned. Client only: the asks
  // API does not return the viewer's own vote, so a reload forgets it and shows the card again.
  const [votes, setVotes] = useState<ReadonlyMap<string, { votes?: number; quorum?: number }>>(() => new Map());
  const noteVote = useCallback(
    (requestId: string, tally: { votes?: number; quorum?: number }) => setVotes((map) => new Map(map).set(requestId, tally)),
    [],
  );
  const liveQuestionIds = useMemo(() => new Set(session.questions.map((q) => q.id)), [session.questions]);
  const livePermissionIds = useMemo(() => new Set(session.permissions.map((p) => p.id)), [session.permissions]);
  const parkedIdByRequest = useMemo(
    () => new Map(parked.filter((ask) => ask.kind === 'question' || ask.kind === 'permission').map((ask) => [ask.request_id, ask.id])),
    [parked],
  );
  const questions = useMemo(() => {
    const parkedQuestions = parked
      .filter((ask) => ask.kind === 'question' && ask.question && !liveQuestionIds.has(ask.request_id))
      .map((ask): QuestionRequest => ({ id: ask.request_id, sessionID: sessionId, questions: ask.question!.questions as QuestionRequest['questions'] }));
    return [...(session.questions as QuestionRequest[]), ...parkedQuestions].filter((q) => !settled.has(q.id));
  }, [session.questions, parked, liveQuestionIds, sessionId, settled]);
  const permissions = useMemo(() => {
    const parkedPermissions = parked
      .filter((ask) => ask.kind === 'permission' && ask.permission && !livePermissionIds.has(ask.request_id))
      .map((ask): PermissionRequest => ({
        id: ask.request_id,
        sessionID: session.runtimeSessionId ?? sessionId,
        permission: ask.permission!.permission,
        patterns: ask.permission!.patterns,
        metadata: ask.permission!.args && typeof ask.permission!.args === 'object' ? (ask.permission!.args as Record<string, unknown>) : {},
        always: ['*'],
      }));
    return parkedPermissions.length ? [...(session.permissions as PermissionRequest[]), ...parkedPermissions] : (session.permissions as PermissionRequest[]);
  }, [session.permissions, session.runtimeSessionId, parked, livePermissionIds, sessionId]);
  const accessAsks = useMemo(() => parked.filter((ask) => ask.kind === 'access' || ask.kind === 'grant'), [parked]);
  const parkedAskId = useCallback(
    (requestId: string) => (liveQuestionIds.has(requestId) || livePermissionIds.has(requestId) ? undefined : parkedIdByRequest.get(requestId)),
    [liveQuestionIds, livePermissionIds, parkedIdByRequest],
  );
  const clarification = useRef<string | null>(null);
  const clarifying = useRef(false);
  const setClarifying = useCallback((sending: boolean) => {
    clarifying.current = sending;
  }, []);
  const onRestoreDraft = options?.onRestoreDraft;
  const noteClarification = useCallback(
    (text: string) => {
      if (clarifying.current) {
        // This text goes back to the composer now. The clarification in flight gives nothing back
        // if it fails, so it never replaces this later draft; its card shows that it failed.
        clarification.current = null;
        onRestoreDraft?.(text);
        return false;
      }
      clarification.current = text;
      return true;
    },
    [onRestoreDraft],
  );
  const restoreClarification = useCallback(() => {
    const text = clarification.current;
    clarification.current = null;
    if (text) onRestoreDraft?.(text);
  }, [onRestoreDraft]);
  // The first question this viewer has not voted on: a vote never hides the next question. All voted: the first, with its tally.
  const live = questions.find((q) => !votes.has(q.id)) ?? questions[0] ?? null;
  const questionRef = useRef<QuestionPromptHandle | null>(null);
  const [action, setAction] = useState<{ label: string | null; canAct: boolean }>({ label: null, canAct: true });
  const onActionChange = useCallback(
    (next: QuestionAction, canAct: boolean) =>
      setAction({
        label: next === 'next' ? tQuestion('nextQuestion') : next === 'submit' ? tQuestion('submitAnswers') : null,
        canAct,
      }),
    [tQuestion],
  );
  // An answered question stays for its fade, then leaves.
  const [shown, setShown] = useState<QuestionRequest | null>(live);
  useEffect(() => {
    if (live) {
      setShown(live);
      return;
    }
    const timer = setTimeout(() => setShown(null), QUESTION_FADE_MS);
    return () => clearTimeout(timer);
  }, [live]);
  const [approvalShown, setApprovalShown] = useState(false);
  const [accessShown, setAccessShown] = useState(false);
  const question = live ?? shown;
  const vote = live ? (votes.get(live.id) ?? null) : null;
  return {
    question,
    questionLive: !!live && question?.id === live.id && !vote,
    vote,
    votedWaiting: live && !vote ? questions.filter((q) => votes.has(q.id)).length : 0,
    noteVote,
    questionRef,
    actionLabel: action.label,
    canAct: action.canAct,
    onActionChange,
    approvalShown,
    setApprovalShown,
    accessShown,
    setAccessShown,
    permissions,
    accessAsks,
    parkedAskId,
    settleQuestion,
    unsettleQuestion,
    noteClarification,
    setClarifying,
    restoreClarification,
    waiting: !!live || approvalShown || accessShown || permissions.length > 0,
  };
}

/**
 * The asks at the end of the Bot's conversation: its question, a connector
 * approval, a colleague-access ask and a permission, each under the "needs
 * you" status line, laid out as on the session page. A live ask is answered
 * through the runtime; a parked one through the asks API.
 */
export function BotAsks({ session, ask }: { session: UseSessionResult; ask: BotAsk }) {
  const t = useTranslations('botPage');
  const tVotes = useTranslations('spaces.reactions');
  const { projectId, sessionId, runtimeSessionId, answerQuestion, rejectQuestion, answerPermission, cancel } = session;
  const steer = useSteerSession(projectId);
  const answerParked = useAnswerSessionAsk(projectId);
  const queryClient = useQueryClient();
  const { question, questionLive, vote, votedWaiting, noteVote, parkedAskId, settleQuestion, unsettleQuestion, setClarifying, restoreClarification, permissions, accessAsks, setAccessShown } = ask;
  // A decided ask leaves the Bot's counts (its row, its header) now, not on the next poll.
  const refreshCounts = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: qk.project.needsYou(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.project.botLists(projectId) });
    void queryClient.invalidateQueries({ queryKey: [...qk.project.bots(projectId), 'bot'] });
  }, [queryClient, projectId]);
  // A connector approval or a colleague-access ask that leaves (decided here or elsewhere) leaves
  // the counts now too. The approval card reads the same audit query.
  const { data: audit } = useSessionAudit(projectId, sessionId);
  const decisions = useMemo(() => approvalNoticeRows(audit?.actions ?? [], {}).length + accessAsks.length, [audit, accessAsks]);
  const lastDecisions = useRef(decisions);
  useEffect(() => {
    if (decisions < lastDecisions.current) refreshCounts();
    lastDecisions.current = decisions;
  }, [decisions, refreshCounts]);
  // A colleague-access ask leaves the cached list before its decision commits
  // (`useAnswerSessionAsk`), so that refresh can read the old counts. The
  // decision's success refreshes them again, once the server holds it.
  const accessIds = useRef(new Set<string>());
  useEffect(() => {
    for (const access of accessAsks) accessIds.current.add(access.id);
  }, [accessAsks]);
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const askId = (event.mutation.state.variables as { askId?: unknown } | undefined)?.askId;
        if (typeof askId === 'string' && accessIds.current.has(askId)) refreshCounts();
      }),
    [queryClient, refreshCounts],
  );
  // A dismissal that failed remounts its card, answerable again.
  const [retries, setRetries] = useState<Record<string, number>>({});
  const dismissFailed = useCallback(
    (requestId: string, error: unknown) => {
      errorToast(t('chat.dismissFailed'), { description: error instanceof Error ? error.message : undefined });
      setRetries((counts) => ({ ...counts, [requestId]: (counts[requestId] ?? 0) + 1 }));
    },
    [t],
  );
  const onReply = useCallback(
    async (requestId: string, answers: string[][]) => {
      const askId = parkedAskId(requestId);
      if (askId) {
        const result: { delivery: string; votes?: number; quorum?: number } = await answerParked.mutateAsync({ askId, answer: { answers } });
        // A vote on a quorum question does not decide it: the card stays with the tally, and the
        // composer unlocks for this viewer. The question closes once enough people agree.
        if (result.delivery === 'voted') {
          noteVote(requestId, { votes: result.votes, quorum: result.quorum });
          refreshCounts();
          return;
        }
      } else await answerQuestion(requestId, answers);
      settleQuestion(requestId);
      refreshCounts();
    },
    [parkedAskId, answerParked, answerQuestion, settleQuestion, noteVote, refreshCounts],
  );
  const onReject = useCallback(
    (requestId: string) => {
      const askId = parkedAskId(requestId);
      // The card leaves and the composer unlocks at once, as on the session page; a refusal brings it back.
      settleQuestion(requestId);
      // Dismissing a parked question closes it; nothing runs, so nothing is stopped.
      const reject = askId ? answerParked.mutateAsync({ askId, answer: { dismiss: true } }) : rejectQuestion(requestId);
      void reject.then(
        () => {
          refreshCounts();
          // Dismissing a live question ends the turn it holds, as on the session page; only once the runtime took it.
          if (!askId) void cancel();
        },
        (error: unknown) => {
          unsettleQuestion(requestId);
          dismissFailed(requestId, error);
        },
      );
    },
    [parkedAskId, answerParked, rejectQuestion, settleQuestion, unsettleQuestion, refreshCounts, cancel, dismissFailed],
  );
  const onDiscuss = useCallback(
    async (text: string) => {
      setClarifying(true);
      try {
        return await steer.mutateAsync({ sessionId, text });
      } catch (error) {
        // The composer cleared the field on send: the text goes back to it.
        restoreClarification();
        throw error;
      } finally {
        setClarifying(false);
      }
    },
    [steer, sessionId, setClarifying, restoreClarification],
  );
  const onPermission = useCallback(
    async (requestId: string, reply: 'once' | 'always' | 'reject') => {
      const askId = parkedAskId(requestId);
      if (askId) await answerParked.mutateAsync({ askId, answer: { reply } });
      else await answerPermission(requestId, reply);
      refreshCounts();
    },
    [parkedAskId, answerParked, answerPermission, refreshCounts],
  );
  // "Allow everything" acts on the chat's own runtime session: only its live permissions get
  // it. A parked permission (a background task's, or one asked before a restart) is decided
  // one request at a time.
  const livePermissions = useMemo(() => permissions.filter((p) => !parkedAskId(p.id)), [permissions, parkedAskId]);
  const parkedPermissions = useMemo(() => permissions.filter((p) => !!parkedAskId(p.id)), [permissions, parkedAskId]);
  // Fade in on the next frame, out while the answered card waits to leave.
  const [visible, setVisible] = useState(false);
  const open = questionLive || !!vote;
  useEffect(() => {
    if (!open) {
      setVisible(false);
      return;
    }
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, [open, question?.id]);

  return (
    <>
      {question ? (
        <div
          className={cn(
            'duration-normal w-full transition-[opacity,transform] ease-out motion-reduce:transition-none',
            visible ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-1 opacity-0',
          )}
        >
          {vote ? (
            // Voted: the question and the tally in place of its actions, until quorum closes it.
            <div className="bg-background w-full rounded-xl border px-4 py-3">
              <p className="text-sm text-pretty">{question.questions.map((q) => q.question).join(' ')}</p>
              <p className="text-muted-foreground mt-1 text-xs">
                {vote.votes !== undefined && vote.quorum !== undefined ? tVotes('voted', { votes: vote.votes, quorum: vote.quorum }) : tVotes('voteCounted')}
              </p>
            </div>
          ) : (
            <>
              <NeedsInputStatus />
              <QuestionPrompt
                key={`${question.id}:${retries[question.id] ?? 0}`}
                ref={ask.questionRef}
                request={question}
                renderPreview={(file) => askPreview(projectId, file)}
                renderFiles={(files) => <AskFiles projectId={projectId} files={files} />}
                onReply={onReply}
                onReject={onReject}
                onDiscuss={onDiscuss}
                onActionChange={ask.onActionChange}
              />
              {votedWaiting > 0 ? <p className="text-muted-foreground mt-2 text-xs">{t('chat.votedWaiting', { count: votedWaiting })}</p> : null}
            </>
          )}
        </div>
      ) : null}
      {/* The approval card stays mounted to report when it has an ask; its status line and frame show only then. */}
      <div className={cn('w-full', !ask.approvalShown && 'hidden')}>
        {ask.approvalShown ? <NeedsInputStatus ask="approval" /> : null}
        <div className={cn(ask.approvalShown && 'bg-background rounded-xl border')}>
          <SessionApprovalPrompt onDockedChange={ask.setApprovalShown} />
        </div>
      </div>
      <div className="w-full empty:hidden">
        <SessionAccessPrompt projectId={projectId} asks={accessAsks} onDockedChange={setAccessShown} />
      </div>
      {livePermissions.length > 0 ? (
        <div className="w-full empty:hidden">
          <SessionPermissionPrompt
            sessionId={runtimeSessionId ?? sessionId}
            permissions={livePermissions}
            onReply={onPermission}
            sessionControls={!!runtimeSessionId}
          />
        </div>
      ) : null}
      {/* A parked permission needs no runtime: it is decided through the asks API. */}
      {parkedPermissions.length > 0 ? (
        <div className="w-full empty:hidden">
          {livePermissions.length > 0 && runtimeSessionId ? null : <NeedsInputStatus ask="permission" />}
          <SessionPermissionPrompt sessionId={runtimeSessionId ?? sessionId} permissions={parkedPermissions} onReply={onPermission} sessionControls={false} />
        </div>
      ) : null}
    </>
  );
}
