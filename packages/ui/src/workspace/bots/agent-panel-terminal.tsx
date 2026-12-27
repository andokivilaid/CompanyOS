'use client';

import { listProjectSessions, PROJECT_SESSION_NAME_LOOKUP_LIMIT } from '@kortix/sdk';
import { contract, qk, useSession } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';

import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { ProjectScope } from '../../internal/project-scope';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { SessionTerminalPanel } from '../../terminal/session-terminal-panel';
import { useAgentPanel } from './agent-panel-context';
import { PANEL_TOOLBAR } from './agent-panel-toolbar';
import { PanelEmpty } from './bot-panel-empty';
import { terminalSessions } from './terminal-sessions';
import { browserSession, type BotChatSessionRef } from './use-bot-browser';

/** The session each Agent's terminal is on. Kept while the page is open: a newer session never takes a shell away. */
const useTerminalSession = create<{ chosen: Readonly<Record<string, string>> }>(() => ({ chosen: {} }));

/**
 * The Terminal tab. An Agent has no computer of its own: each of its sessions
 * has one. The tab names the session its shell is on, and offers the others.
 * Opening it starts that session's computer.
 */
export function TerminalPanel() {
  const t = useTranslations('botPage.panel');
  const { projectId, bot, sessions } = useAgentPanel();
  const key = `${projectId}:${bot.bot_id}`;
  const chosen = useTerminalSession((state) => state.chosen[key]);
  const first = browserSession(sessions)?.session_id;
  const choose = (sessionId: string) => useTerminalSession.setState((state) => ({ chosen: { ...state.chosen, [key]: sessionId } }));
  const sessionId = chosen ?? first;
  // The default is kept too: a session that starts later must not replace the shell on screen.
  useEffect(() => {
    if (!chosen && first) useTerminalSession.setState((state) => ({ chosen: { ...state.chosen, [key]: first } }));
  }, [chosen, first, key]);
  if (!sessionId) return <PanelEmpty>{t('noTerminal')}</PanelEmpty>;
  return <Terminal key={key} projectId={projectId} sessionId={sessionId} sessions={sessions} choose={choose} />;
}

function Terminal({ projectId, sessionId, sessions, choose }: { projectId: string; sessionId: string; sessions: readonly BotChatSessionRef[]; choose: (sessionId: string) => void }) {
  const t = useTranslations('botPage.panel');
  const locale = useLocale();
  const names = useQuery({
    queryKey: qk.project.sessions(projectId),
    queryFn: () => listProjectSessions(projectId, { limit: PROJECT_SESSION_NAME_LOOKUP_LIMIT }),
    ...contract('inventory'),
  });
  const listed = terminalSessions(sessions.some((session) => session.session_id === sessionId) ? sessions : [...sessions, { session_id: sessionId, created_at: '', status: 'done' }]);
  const name = (session: BotChatSessionRef) =>
    names.data?.find((item) => item.session_id === session.session_id)?.name ||
    (session.created_at ? t('sessionFrom', { time: relativeTime(session.created_at, locale) }) : t('thisSession'));
  const shown = listed.find((session) => session.session_id === sessionId)!;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={PANEL_TOOLBAR}>
        {listed.length > 1 ? (
          <Select value={sessionId} onValueChange={choose}>
            <SelectTrigger aria-label={t('terminalSession')} className="max-w-full min-w-0">
              <SelectValue>{name(shown)}</SelectValue>
            </SelectTrigger>
            <SelectContent align="start">
              {listed.map((session) => (
                <SelectItem key={session.session_id} value={session.session_id}>
                  <span className="truncate">{name(session)}</span>
                  {session.status === 'running' ? <span className="text-muted-foreground ml-2 text-xs">{t('sessionWorking')}</span> : null}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <p className="text-muted-foreground min-w-0 truncate py-1 text-sm">{name(shown)}</p>
        )}
      </div>
      <SessionShell key={sessionId} projectId={projectId} sessionId={sessionId} />
    </div>
  );
}

function SessionShell({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      <SessionTerminalPanel sessionId={session.runtimeSessionId ?? sessionId} projectId={projectId} projectSessionId={sessionId} />
    </ProjectScope>
  );
}
