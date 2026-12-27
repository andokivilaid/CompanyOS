'use client';

/**
 * The take-over card under the agent's `request_human` call (the Browser
 * connector): the one step only the person can do in the session's browser,
 * a sign-in code, a payment confirmation, a captcha that stays up. It is the
 * Connect card's own frame and row (`PersonActionCard`, `PersonActionRow`):
 * the reason, and Take over.
 *
 * Take over opens the session's Cloud browser panel and takes control there,
 * in one click (`requestCloudBrowserTakeover`, consumed by `SessionCloudBrowser`).
 * Until the call shows its handoff id (it still runs, or its output hides the
 * id) the button reads Open: the same panel, and no control is asked for.
 * The person presses Done in the panel; the API tells the agent, which resumes
 * on the same tab. The card reads the request from the session's browser
 * (`SessionBrowser.request`) and settles once a fresh read no longer shows that
 * request.
 */

import { type ToolCallBlock, toolCallBrowserRequest } from '@kortix/sdk';
import { sessionBrowserKeys, useSessionBrowser } from '@kortix/sdk/react';
import { BrowserIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from '../../i18n';
import { useSessionBrowserStore } from '../../internal/stores/session-browser-store';
import { Button } from '../../primitives/button';
import { openSessionQuickView } from '../panel/open-session-quick-view';
import { PersonActionCard, PersonActionRow, useSessionConnectRequests } from './session-connect-card';

/** The card for a call that asked the person to take over the browser; nothing for any other call, or outside a session that can act. */
export function BrowserRequestCard({ call, className }: { call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>; className?: string }) {
  const context = useSessionConnectRequests();
  const asked = toolCallBrowserRequest(call);
  if (!context || !asked) return null;
  return <BrowserRequestNotice projectId={context.projectId} sessionId={context.sessionId} reason={asked.reason} requestId={asked.requestId} className={className} />;
}

function BrowserRequestNotice({
  projectId,
  sessionId,
  reason,
  requestId,
  className,
}: {
  projectId: string;
  sessionId: string;
  reason: string | null;
  /** The request the call answered with; null while the call runs, or when its output does not show it. */
  requestId: string | null;
  className?: string;
}) {
  const t = useTranslations('browserRequest');
  const [stopped, setStopped] = useState(false);
  // An old card stops reading the browser once its request is seen gone; a newer request replaces it.
  const status = useSessionBrowser(projectId, sessionId, { enabled: !stopped });
  const open = status.data?.browser?.request ?? null;
  // An id that arrives on a card already shown: a read from before it, done or on its way, says nothing about that
  // handoff, so the browser is read again first.
  const queryClient = useQueryClient();
  const [readFor, setReadFor] = useState(requestId);
  useEffect(() => {
    if (readFor === requestId) return;
    const queryKey = sessionBrowserKeys.session(projectId, sessionId);
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.refetchQueries({ queryKey }))
      .then(() => setReadFor(requestId));
  }, [readFor, requestId, queryClient, projectId, sessionId]);
  const settled = !!requestId && readFor === requestId && status.isSuccess && status.isFetchedAfterMount && open?.id !== requestId;
  if (settled && !stopped) setStopped(true);

  const openBrowser = () => {
    if (requestId) useSessionBrowserStore.getState().requestCloudBrowserTakeover(sessionId, requestId);
    openSessionQuickView('cloud-browser', 'chat');
  };

  return (
    <PersonActionCard done={settled} headline={settled ? t('finished') : t('waiting')} icon={BrowserIcon} testId="browser-request-card" className={className}>
      <PersonActionRow
        testId="browser-request-row"
        title={reason ?? open?.reason ?? t('fallbackReason')}
        detail={settled ? t('subtitleDone') : t('subtitleWaiting')}
        done={settled}
        doneLabel={t('finished')}
        action={
          <Button type="button" className="shrink-0" onClick={openBrowser} data-testid="browser-request-take-over">
            {requestId ? t('takeOver') : t('open')}
          </Button>
        }
      />
    </PersonActionCard>
  );
}
