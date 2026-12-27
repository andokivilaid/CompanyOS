'use client';

import { useProjectSession, useSessionPrompts } from '@kortix/sdk/react';
import { useContext, useMemo, type ReactNode } from 'react';

import { AgentMark } from '../../internal/components/agent-mark';
import { cn } from '../../lib/utils';
import { errorToast } from '../../primitives/toast';
import { UserAvatar } from '../../primitives/user-avatar';
import { useUiViewerId } from '../../providers/ui-provider';
import { COMPOSER_RAISED_CARD_CLASS } from '../composer/composer';
import { ComposerChatInput } from '../composer/composer-chat-input';
import type { DraftScope } from '../composer/draft/composer-draft';
import { projectQueueRows } from '../composer/queue-projection';
import { QueuedPromptList } from '../composer/queued-prompt-list';
import { useInstantSessionSend } from '../composer/use-instant-session-send';
import { participantLabel } from '../participants/session-participants';
import { MESSAGE_TEXT_CLASS, MessageRow } from '../turn/message-row';
import {
  parseAgentMentionReferences,
  parseFileMentionReferences,
  parseFileReferences,
  parseSessionReferences,
  stripReplyContexts,
} from './message-parsing';
import { TranscriptRowsContext, type TranscriptRows } from './transcript-rows';
import { TypingIndicator } from './typing-indicator';
import { useTranslations } from '../../i18n';

/** The sentence a person typed, without the ref blocks the composer folds in. */
function promptSentence(text: string): string {
  let clean = parseFileReferences(text).cleanText;
  clean = parseSessionReferences(clean).cleanText;
  clean = parseFileMentionReferences(clean).cleanText;
  clean = parseAgentMentionReferences(clean).cleanText;
  return stripReplyContexts(clean).trim();
}

/**
 * A prompt not yet in the transcript, as a channel thread draws it: the
 * author's row and, in a messages-only thread while it waits, the agent's row
 * with its typing orb. The thread panel's boot body and its first-prompt
 * stand-in draw this one row, so the hand-over to the transcript's own row does
 * not move.
 */
export function PendingPromptRows({
  text,
  author,
  busy = true,
}: {
  text: string;
  author: TranscriptRows['owner'];
  busy?: boolean;
}) {
  const rows = useContext(TranscriptRowsContext);
  const name = author ? participantLabel(author) : '';
  return (
    <>
      <MessageRow
        avatar={<UserAvatar email={author?.email ?? ''} name={name} avatarUrl={author?.avatarUrl} colorKey={author?.id} size="lg" />}
        name={name || rows?.unknownAuthor}
      >
        <p className={cn(MESSAGE_TEXT_CLASS, 'text-pretty whitespace-pre-wrap wrap-anywhere')}>{promptSentence(text)}</p>
      </MessageRow>
      {busy ? <AgentBusyRow /> : null}
    </>
  );
}

/**
 * A messages-only thread's agent row while it has drawn nothing yet: its pixel
 * mark, its name and its typing orb, where a working turn's answer row draws
 * them (`SessionTurn` in rows mode: the body opens `mt-0.5`). The orb moves only
 * while a model works (`working`); a prompt on its way holds it still, and after
 * 2 s says "Starting…" (KRTX-6061). Null everywhere else: a wait is not
 * thinking, and the composer's Stop says that a prompt is on its way (KRTX-6060).
 */
export function AgentBusyRow({ working = false }: { working?: boolean }) {
  const rows = useContext(TranscriptRowsContext);
  const tTurn = useTranslations('sessionUi.turn');
  if (!rows?.messagesOnly) return null;
  return (
    <MessageRow
      avatar={<AgentMark slug={rows.agentSlug ?? 'kortix'} size={28} tile={36} label={rows.agent} />}
      name={rows.agent}
    >
      <div className="mt-0.5">
        <TypingIndicator name={rows.agent} still={!working} detail={working ? null : tTurn('starting')} detailDelayMs={2000} />
      </div>
    </MessageRow>
  );
}

/**
 * A thread whose computer is still coming up (no runtime session yet).
 * The session page shows `InstantSessionShell` here; a thread panel shows the
 * same thing: the first prompt, and a working reply composer. A reply typed now
 * joins the session's prompt inbox and runs once the computer is up, as on the
 * session page.
 *
 * A channel thread draws the prompt as rows (its author, the agent's busy row).
 * A bubble thread (`transcript` given) draws its own prompt and `notice`, and its
 * composer keeps `SessionChat`'s insets, so nothing moves when the chat takes over.
 */
export function ThreadBootRows({
  projectId,
  sessionId,
  composerPlaceholder,
  composerTop,
  readOnly = false,
  transcript,
  notice,
}: {
  projectId: string;
  sessionId: string;
  composerPlaceholder?: string;
  composerTop?: ReactNode;
  readOnly?: boolean;
  /** A bubble thread: what the transcript shows while the computer comes up. Absent: channel rows. */
  transcript?: ReactNode;
  /** A bubble thread: drawn under the transcript (the start loader's notes). */
  notice?: ReactNode;
}) {
  const rows = useContext(TranscriptRowsContext);
  const promptInbox = useSessionPrompts(projectId, sessionId);
  const { submitted, effectiveSubmission, extraSends, handleSend } = useInstantSessionSend({
    projectId,
    sessionId,
    hydrated: true,
    promptInbox,
  });
  const viewerId = useUiViewerId();
  const projectSession = useProjectSession(projectId, sessionId, { enabled: !!projectId && !!sessionId }).data;
  const queue = useMemo(
    () =>
      projectQueueRows({
        prompts: promptInbox.prompts,
        drafts: extraSends.map((entry) => ({
          clientMessageId: entry.id,
          text: entry.text,
          files: entry.files,
          placement: entry.placement,
          createdAtMs: 0,
          posted: false,
        })),
        viewer: { userId: viewerId, managesSession: projectSession?.can_manage_lifecycle !== false },
      }),
    [promptInbox.prompts, extraSends, viewerId, projectSession?.can_manage_lifecycle],
  );
  // The session page's draft key: a draft typed here is there once the chat mounts.
  const draftScope = useMemo<DraftScope>(() => ({ kind: 'session', sessionId }), [sessionId]);
  const text = effectiveSubmission?.text ?? projectSession?.first_prompt ?? null;
  const bubbles = transcript !== undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {bubbles ? (
        <>
          <div className="scrollbar-hide flex min-h-0 flex-1 flex-col overflow-y-auto">{transcript}</div>
          {notice ? <div className="shrink-0">{notice}</div> : null}
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pt-4">
          {text ? <PendingPromptRows text={text} author={rows?.owner ?? null} /> : null}
        </div>
      )}
      {readOnly ? null : (
        <ComposerChatInput
          cardClassName={COMPOSER_RAISED_CARD_CLASS}
          onSend={handleSend}
          sessionId={sessionId}
          projectId={projectId}
          draftScope={draftScope}
          projectSession={projectSession}
          placeholder={composerPlaceholder}
          // The first prompt is the turn: the box stays typeable, a send queues.
          isBusy={!!submitted}
          sessionWorking={!!submitted}
          stopDisabled={!!submitted}
          aboveSlot={
            <QueuedPromptList
              rows={queue.rows}
              heldCount={queue.heldCount}
              onResume={() => void promptInbox.hold(false).catch((error) => errorToast(error.message))}
              onRemove={(id) => void promptInbox.remove(id).catch((error) => errorToast(error.message))}
              onRetry={(id) => void promptInbox.retry(id).catch((error) => errorToast(error.message))}
            />
          }
          cardTab={composerTop}
          // Rows: the panel's rows run `px-5`, as `SessionChat`'s composer in the panel.
          // Bubbles: `SessionChat`'s defaults.
          underbarPlacement={bubbles ? undefined : 'inline'}
          parentClassName={bubbles ? undefined : 'max-w-none px-5 pb-4'}
        />
      )}
    </div>
  );
}
