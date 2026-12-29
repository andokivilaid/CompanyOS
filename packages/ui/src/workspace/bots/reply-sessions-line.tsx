'use client';

import { sessionWorkState } from '@kortix/sdk';
import { useAllBotRuns } from '@kortix/sdk/react';
import { ChatTeardropIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle } from '../../internal/lib/session-summary';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { useSessionIds } from '../../providers/session-ids';
import { useLinkedSession } from '../../session/reference/linked-session';
import type { OpenWork } from './bot-conversation-rows';
import type { ReplySession } from './reply-sessions';
import { TaskStatusGlyph } from './tasks/task-status';
import { LineHook, QUIET_LINE } from './work-progress-parts';

/** One session of the list: its state, as on a task row, and its name. */
function SessionRow({ projectId, session, onOpen }: { projectId: string; session: ReplySession; onOpen: OpenWork }) {
  const t = useTranslations('markdownSessionLinks');
  // Mounts with the menu, so a reply nobody opens reads nothing.
  const { data } = useLinkedSession(projectId, session.sessionId);
  const own = data ? getSessionDisplayTitle(data) : UNTITLED_SESSION_LABEL;
  const title = session.title ?? (own === UNTITLED_SESSION_LABEL ? t('untitled') : own);
  return (
    <DropdownMenuItem onSelect={() => onOpen(session.sessionId, title)}>
      {data ? (
        <TaskStatusGlyph task={{ kind: 'task', status: data.attention ? 'needs_you' : sessionWorkState(data) === 'running' ? 'working' : 'done' }} />
      ) : (
        // Not read yet, or not theirs to read: no state is claimed.
        <ChatTeardropIcon aria-hidden />
      )}
      <span className="min-w-0 truncate" title={title}>
        {title}
      </span>
    </DropdownMenuItem>
  );
}

/**
 * The work behind a reply: "2 sessions" in quiet words, tied to its bubble by a
 * curve. One session opens beside the chat; several are listed first.
 */
export function ReplySessionsButton({ sessions, onOpen }: { sessions: readonly ReplySession[]; onOpen: OpenWork }) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  const only = sessions.length === 1 ? sessions[0]! : null;
  const runs = useAllBotRuns(projectId ?? '', { enabled: !!projectId && !!only && !only.title }).data;
  if (!projectId) return null;
  const words = t('sessionsBehind', { count: sessions.length });
  const onlyTitle = only ? (only.title ?? runs?.find((run) => run.session_id === only.sessionId)?.title.trim()) || t('viewWork') : '';
  return (
    <div className="flex max-w-full min-w-0 items-center gap-0.5 pl-3">
      <LineHook />
      {only ? (
        <button type="button" data-testid="reply-sessions" title={onlyTitle} onClick={() => onOpen(only.sessionId, onlyTitle)} className={QUIET_LINE}>
          {words}
        </button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-testid="reply-sessions" className={QUIET_LINE}>
              {words}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-80">
            {sessions.map((session) => (
              <SessionRow key={session.sessionId} projectId={projectId} session={session} onOpen={onOpen} />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
