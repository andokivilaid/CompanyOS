'use client';

/**
 * The page-level boot and notice states the audit lab forces above the
 * conversation, drawn by the same components the session page uses for them.
 */

import { Button } from '@kortix/ui/button';
import { SessionConnectingBanner, SessionNoticeBanner } from '@kortix/ui/session';

import { SessionImageBanner } from '@/features/session/session-image-status';

import { useAuditLabStore } from './audit-lab-store';

export function AuditLabPageState({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const page = useAuditLabStore((s) => (s.open ? s.config.page : 'none'));
  switch (page) {
    case 'connecting':
      return <SessionConnectingBanner projectId={projectId} sessionId={sessionId} note="Waking the computer. This takes about 20 seconds." />;
    case 'image':
      return <SessionImageBanner step={{ state: 'building', since: new Date(Date.now() - 74_000).toISOString(), image: 'kortix-mykortix-dev-8a36b0a0' } as never} />;
    case 'notice-stopped':
      return (
        <SessionNoticeBanner
          tone="warning"
          title="This session's computer is gone"
          message="The conversation is saved. Start a new computer to keep working."
          action={<Button variant="outline">Restart</Button>}
        />
      );
    case 'notice-failed':
      return (
        <SessionNoticeBanner
          tone="destructive"
          title="The computer did not start"
          message="The sandbox provider answered 503 three times."
          action={<Button variant="outline">Try again</Button>}
        />
      );
    default:
      return null;
  }
}
