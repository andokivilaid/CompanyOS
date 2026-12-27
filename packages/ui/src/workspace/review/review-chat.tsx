'use client';

import { agentDisplayName } from '@kortix/shared';
import { useSessionPrompts } from '@kortix/sdk/react';
import { FileTextIcon } from '@phosphor-icons/react';
import { useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { ErrorState } from '../../primitives/error-state';
import { errorToast } from '../../primitives/toast';
import { CloseAction, SubagentActions, SubagentBody, SubagentMessageBox, useSubagent } from '../../session/agents/subagent-dialog-content';
import { ChatQueueLines } from '../../session/composer/chat-queue-lines';
import { projectQueueRows } from '../../session/composer/queue-projection';
import { ReviewFileGlyph, reviewFilesOf } from './review-file';
import type { ReviewItem } from './types';

/**
 * What the person has on screen, for the agent only (the chat hides the block).
 * A change it makes comes back as the next version of the same review.
 */
export function reviewContext(item: ReviewItem): string {
  const work = item.kind === 'output' ? item.detail.work : undefined;
  // `<` is escaped: a title cannot end the block early.
  const fields = JSON.stringify({ review_item_id: item.id, title: item.title, revision: work?.revision }).replace(/</g, '\\u003c');
  const open = item.status === 'needs_you' || item.status === 'waiting';
  return [
    '<kortix_system type="session-context" source="kortix-review">',
    'The person wrote this message while looking at this submitted work in Review. It is a message, not a review decision: it approves nothing.',
    fields,
    ...(work && open
      ? [`If it asks for a change, return the revised files to this review: submit with review_item_id ${item.id} and expected_revision ${work.revision}.`]
      : []),
    '</kortix_system>',
  ].join('\n');
}

/**
 * The conversation the work came from, beside the work: live, and answered from
 * here. It is read from the API (`SessionPeek`), so opening a review wakes no
 * computer, and it can stand over the page that shows the same session.
 */
export function ReviewChat({ projectId, sessionId, item, onClose, onLeave }: {
  projectId: string;
  sessionId: string;
  item: ReviewItem;
  /** Draws the ×. Absent: the panel closes from its own button. */
  onClose?: () => void;
  /** The person opens the session's page. */
  onLeave?: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tSub = useTranslations('multiAgent.subagent');
  const sub = useSubagent(projectId, sessionId, undefined, true);
  const agent = agentDisplayName(item.agent);
  // A message the agent never got, and a Stop that holds the rest: said here, or the reply looks sent.
  const inbox = useSessionPrompts(projectId, sessionId);
  const { rows, heldCount } = projectQueueRows({ prompts: inbox.prompts });
  const [busy, setBusy] = useState(false);
  const column = useRef<HTMLElement>(null);
  const about = reviewFilesOf(item)[0];
  const change = (run: () => Promise<unknown>) => {
    // The pressed button leaves with its line: the keyboard goes to the reply box, not into the previewed page.
    column.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
    setBusy(true);
    run()
      .catch((error: unknown) => errorToast(tSub('sendFailed'), { description: error instanceof Error ? error.message : undefined }))
      .finally(() => setBusy(false));
  };
  return (
    <section ref={column} aria-label={t('chatWith', { agent })} data-testid="review-chat" className="flex h-full min-h-0 min-w-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b ps-4 pe-2">
        <AgentMark slug={item.agent} hint={false} />
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{agent}</h2>
        <SubagentActions sub={sub} projectId={projectId} sessionId={sessionId} onLeave={() => onLeave?.()}>
          {onClose ? <CloseAction onClose={onClose} /> : null}
        </SubagentActions>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        {sub.kind === 'legacy' ? (
          // The session is gone: the work can still be reviewed.
          <ErrorState size="sm" className="m-auto" title={tSub('loadFailed')} />
        ) : (
          <SubagentBody sub={sub} projectId={projectId} sessionId={sessionId} density="compact" showPending />
        )}
      </div>
      {sub.kind === 'peek' ? (
        <>
          <div className="px-4 pb-2 empty:hidden">
          <ChatQueueLines
            rows={rows}
            heldCount={heldCount}
            resumePending={busy}
            onResume={() => change(() => inbox.hold(false))}
            onRetry={(id) => change(() => inbox.retry(id))}
            onRemove={(id) => change(() => inbox.remove(id))}
            reasons
          />
        </div>
        {/* What the reply is about. */}
        <p data-testid="review-chat-about" className="text-muted-foreground mx-auto mb-2 flex max-w-[80%] shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs">
          {about ? <ReviewFileGlyph file={about} /> : <FileTextIcon className="size-4 shrink-0" />}
          <span className="truncate">{item.title}</span>
        </p>
        <SubagentMessageBox
          key={sessionId}
          projectId={projectId}
          sessionId={sessionId}
          name={agent}
          placeholder={t('chatPlaceholder')}
          about={reviewContext(item)}
          onSent={sub.refreshRow}
          className="px-3 pb-3"
          autoFocus={false}
        />
        </>
      ) : null}
    </section>
  );
}
