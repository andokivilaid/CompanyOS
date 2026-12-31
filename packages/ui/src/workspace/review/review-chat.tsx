'use client';

import { agentDisplayName } from '@kortix/shared';
import { useSessionPrompts } from '@kortix/sdk/react';
import { ArrowUpRightIcon, CaretDownIcon } from '@phosphor-icons/react';
import { useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import { errorToast } from '../../primitives/toast';
import { Close } from '../../icons/close';
import { UiLink } from '../../providers/ui-provider';
import { CloseAction, SubagentActions, SubagentBody, SubagentMessageBox, useSubagent } from '../../session/agents/subagent-dialog-content';
import { ChatQueueLines } from '../../session/composer/chat-queue-lines';
import { projectQueueRows } from '../../session/composer/queue-projection';
import { useMadeRow } from '../../session/reference/session-made-pills';
import { TranscriptFloatContext } from '../../session/thread/transcript-float';

/**
 * The conversation the work came from, beside the work: live, and answered from
 * here. It is read from the API (`SessionPeek`), so opening a review wakes no
 * computer, and it can stand over the page that shows the same session.
 */
export function ReviewChat({ projectId, sessionId, agent: agentSlug, about, onClose, onHide, onLeave, barClassName }: {
  projectId: string;
  sessionId: string;
  /** The agent of the session. */
  agent: string | undefined;
  /** What the person has on screen, for the agent only (`reviewContext`). */
  about?: string;
  /** Draws the ×. Absent: the panel closes from its own button. */
  onClose?: () => void;
  /** Closes the panel from the header's menu, where it draws no ×. */
  onHide?: () => void;
  /** The person opens the session's page. */
  onLeave?: () => void;
  /** The bar's height, where the bar beside it has another one: their rules meet. */
  barClassName?: string;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tSub = useTranslations('multiAgent.subagent');
  const tArtifacts = useTranslations('artifacts');
  const sub = useSubagent(projectId, sessionId, undefined, true);
  const made = useMadeRow(projectId, sessionId);
  // A question from an older server names no agent: the session's own row does.
  const slug = agentSlug ?? sub.agent?.agent;
  const agent = slug ? agentDisplayName(slug) : sub.name;
  // A message the agent never got, and a Stop that holds the rest: said here, or the reply looks sent.
  const inbox = useSessionPrompts(projectId, sessionId);
  const { rows, heldCount } = projectQueueRows({ prompts: inbox.prompts });
  const [busy, setBusy] = useState(false);
  const column = useRef<HTMLElement>(null);
  const change = (run: () => Promise<unknown>) => {
    // The pressed button leaves with its line: the keyboard goes to the reply box, not into the previewed page.
    column.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
    setBusy(true);
    run()
      .catch((error: unknown) => errorToast(tSub('sendFailed'), { description: error instanceof Error ? error.message : undefined }))
      .finally(() => setBusy(false));
  };
  const hide = onClose ?? onHide;
  // One menu for the name and for a right click on the bar, as on a tab of the Agent's panel.
  const menu = (Item: typeof DropdownMenuItem) => (
    <>
      <Item asChild>
        <UiLink href={uiRoutes().session(projectId, sessionId)} onClick={onLeave}>
          <ArrowUpRightIcon />
          {tArtifacts('openSession')}
        </UiLink>
      </Item>
      {hide ? (
        <Item onSelect={hide}>
          <Close />
          {tSub('close')}
        </Item>
      ) : null}
    </>
  );
  return (
    <section ref={column} aria-label={t('chatWith', { agent })} data-testid="review-chat" className="flex h-full min-h-0 min-w-0 flex-col">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <header className={cn('flex h-12 shrink-0 items-center gap-2 border-b ps-2 pe-2', barClassName)}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" className="min-w-0">
                  {slug ? <AgentMark slug={slug} hint={false} /> : null}
                  <h2 className="min-w-0 truncate">{agent}</h2>
                  <CaretDownIcon className="text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">{menu(DropdownMenuItem)}</DropdownMenuContent>
            </DropdownMenu>
            <span className="min-w-0 flex-1" />
            <SubagentActions sub={sub} projectId={projectId} sessionId={sessionId} onLeave={() => onLeave?.()} openPage={false}>
              {onClose ? <CloseAction onClose={onClose} /> : null}
            </SubagentActions>
          </header>
        </ContextMenuTrigger>
        <ContextMenuContent>{menu(ContextMenuItem)}</ContextMenuContent>
      </ContextMenu>
      <div className="flex min-h-0 flex-1 flex-col">
        {sub.kind === 'legacy' ? (
          // The session is gone: the work can still be reviewed.
          <ErrorState size="sm" className="m-auto" title={tSub('loadFailed')} />
        ) : (
          <TranscriptFloatContext.Provider value={made}>
            <SubagentBody sub={sub} projectId={projectId} sessionId={sessionId} density="compact" showPending />
          </TranscriptFloatContext.Provider>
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
        <SubagentMessageBox
          key={sessionId}
          projectId={projectId}
          sessionId={sessionId}
          name={agent}
          placeholder={t('chatPlaceholder')}
          about={about}
          onSent={sub.refreshRow}
          className="px-3 pb-3"
          autoFocus={false}
        />
        </>
      ) : null}
    </section>
  );
}
