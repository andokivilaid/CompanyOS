'use client';

/**
 * The page of a session link the viewer cannot open. A session that is gone
 * says so. A private session of their workspace (its 404 carries
 * `request_access`) offers Request access, waits for the decision, and opens
 * here once the person who can share it approves.
 */

import { getWorkspaceSession, requestAccessOf, sessionStartKey, type RequestAccessInput } from '@kortix/sdk';
import { errorStatus, qk, useGrantRequests, useWorkspaceSession } from '@kortix/sdk/react';
import { RequestAccess } from '@kortix/ui/access';
import { Button } from '@kortix/ui/button';
import { EmptyState } from '@kortix/ui/empty-state';
import { ErrorState } from '@kortix/ui/error-state';
import { LockIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type ReactNode, useEffect, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

/** How often the page asks whether the request was decided. */
const DECISION_POLL_MS = 15_000;

export function UnreadableSession({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const t = useTranslations('sessionPage');
  const request = requestAccessOf(useWorkspaceSession(projectId, sessionId).error);
  const back = (
    <Button asChild variant="outline">
      <Link href={`/workspaces/${projectId}`} prefetch>
        {t('backToProject')}
      </Link>
    </Button>
  );
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      {request ? (
        <PrivateSession projectId={projectId} sessionId={sessionId} request={request} back={back} />
      ) : (
        <ErrorState title={t('missing.title')} description={t('missing.message')} action={back} />
      )}
    </div>
  );
}

function PrivateSession({
  projectId,
  sessionId,
  request,
  back,
}: {
  projectId: string;
  sessionId: string;
  request: RequestAccessInput;
  back: ReactNode;
}) {
  const t = useTranslations('sessionPage.private');
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<'ask' | 'waiting' | 'denied'>('ask');
  const { data, dataUpdatedAt } = useGrantRequests(projectId, phase === 'waiting' ? { refetchInterval: DECISION_POLL_MS } : {});
  // The list holds the viewer's own requests and the ones they may decide; nobody decides on a session they cannot open.
  const open = data?.requests.some((r) => r.resource_type === 'session' && r.resource_id === sessionId) ?? false;
  if (open && phase !== 'waiting') setPhase('waiting');

  // The request left the open list: decided. The session itself says how.
  const decided = phase === 'waiting' && !open;
  useEffect(() => {
    if (!decided) return;
    getWorkspaceSession(projectId, sessionId, { showErrors: false }).then(
      (session) => {
        // A stale `/start` 404 would keep the boundary on this page.
        void queryClient.resetQueries({ queryKey: sessionStartKey(projectId, sessionId) });
        queryClient.setQueryData(qk.project.session(projectId, sessionId), session);
        void queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
      },
      (error: unknown) => {
        // Any other failure waits for the next poll.
        if (errorStatus(error) === 404) setPhase('denied');
      },
    );
  }, [decided, dataUpdatedAt, projectId, sessionId, queryClient]);

  if (phase === 'waiting') return <EmptyState icon={LockIcon} title={t('waitingTitle')} description={t('waitingMessage')} action={back} />;
  return (
    <EmptyState
      icon={LockIcon}
      title={t('title')}
      description={phase === 'denied' ? t('denied') : t('message')}
      action={
        <div className="flex w-full flex-col items-center gap-3">
          <RequestAccess workspaceId={projectId} request={request} />
          {back}
        </div>
      }
    />
  );
}
