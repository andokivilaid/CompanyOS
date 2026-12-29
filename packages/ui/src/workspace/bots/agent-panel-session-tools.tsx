'use client';

import { useSession, type UseSessionResult } from '@kortix/sdk/react';
import { useEffect, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { ProjectScope } from '../../internal/project-scope';
import { SessionPanelContext } from '../../internal/stores/session-panel-context';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { AppPreview } from '../../session/panel/easy/app-preview';
import { quickBrowserOutput } from '../../session/panel/easy/easy-panel-logic';
import { noteBrowserApps, resumableFrameHistory } from '../../session/panel/easy/frame-history';
import { SessionPanelFallback } from '../../session/panel/panel-fallback';
import { usePanelDerivations } from '../../session/panel/shared/use-panel-derivations';
import { SessionBootStatus } from '../../session/status/session-starting-loader';
import { SessionTerminalPanel } from '../../terminal/session-terminal-panel';

interface ToolProps {
  projectId: string;
  sessionId: string;
}

/** One session's own shell. Opening it starts that session's computer. */
export function SessionTerminal(props: ToolProps) {
  return (
    <SessionComputer {...props}>
      {(session) => <SessionTerminalPanel sessionId={session.runtimeSessionId ?? props.sessionId} projectId={props.projectId} projectSessionId={props.sessionId} />}
    </SessionComputer>
  );
}

/** One session's own browser: the ports of its computer, as the Browser on its page shows them. */
export function SessionBrowser({ onClose, ...props }: ToolProps & { onClose: () => void }) {
  return (
    <SessionComputer {...props}>
      {(session) =>
        // The page it opens on comes from what the session ran: its messages are read first.
        session.isLoading && session.messages.length === 0 ? (
          <SessionBootStatus {...props} />
        ) : (
          <>
            <Preview {...props} runtimeSessionId={session.runtimeSessionId ?? props.sessionId} onClose={onClose} />
            <SessionPanelFallback projectId={props.projectId} projectSessionId={props.sessionId} runtimeSessionId={session.runtimeSessionId} />
          </>
        )
      }
    </SessionComputer>
  );
}

/**
 * `children` once the app's one live runtime is this session's. Before that it may still be another
 * session's, and a shell or a port opened then would be that computer's.
 */
function SessionComputer({ projectId, sessionId, children }: ToolProps & { children: (session: UseSessionResult) => ReactNode }) {
  const t = useTranslations('botPage');
  const session = useSession(projectId, sessionId);
  let body: ReactNode;
  if (session.switched) body = children(session);
  else if (session.isError)
    body = (
      <ErrorState
        size="sm"
        title={t('panel.sessionFailed')}
        action={
          <Button variant="outline" onClick={session.retry}>
            {t('chat.retry')}
          </Button>
        }
      />
    );
  else body = <SessionBootStatus projectId={projectId} sessionId={sessionId} />;
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      {/* A chat that mounts its own session has a panel: that one's files and apps are not this session's. */}
      <SessionPanelContext.Provider value={null}>
        <div className="flex min-h-0 flex-1 flex-col [&>*]:min-h-0 [&>*]:flex-1">{body}</div>
      </SessionPanelContext.Provider>
    </ProjectScope>
  );
}

function Preview({ projectId, sessionId, runtimeSessionId, onClose }: ToolProps & { runtimeSessionId: string; onClose: () => void }) {
  const { apps } = usePanelDerivations({ sessionId: runtimeSessionId, projectId, projectSessionId: sessionId, isSessionBusy: false });
  // As the session page's Browser: back to the page it was on, else the session's running app, else the start page.
  const [start] = useState(() => {
    const urls = apps.map((app) => app.url ?? '');
    const resumed = resumableFrameHistory(runtimeSessionId, urls);
    return { urls, output: quickBrowserOutput(apps, resumed && { url: resumed.entries[resumed.index] }) };
  });
  useEffect(() => noteBrowserApps(runtimeSessionId, start.urls), [runtimeSessionId, start]);
  return (
    <AppPreview
      url={start.output.url ?? ''}
      name={start.output.name}
      projectId={projectId}
      shareContext={{ projectId, sessionId }}
      historyKey={runtimeSessionId}
      onClose={onClose}
    />
  );
}
