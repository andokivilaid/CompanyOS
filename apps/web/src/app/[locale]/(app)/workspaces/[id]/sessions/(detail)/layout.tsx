'use client';

import { useRetainSessionLog } from '@kortix/sdk/react';
import { SessionDriveFilesScope } from '@kortix/ui/internal/files/session-drive-files';
import { useParams } from 'next/navigation';
import { Activity, Fragment, type ReactNode, useState } from 'react';

import { ProjectSessionRoute } from './[sessionId]/project-session-view';
import { type KeptSessionViews, showSessionView } from './kept-session-views';

/**
 * The session views, above the `[sessionId]` segment (KRTX-5860).
 *
 * The page under `[sessionId]` used to render the view, so every switch unmounted
 * the session it left and mounted the destination from nothing: the chat, its
 * turns and their markdown, then their layout. Here the last opened sessions
 * (`KEPT_SESSION_VIEWS`) stay mounted, each in a hidden
 * `<Activity>`: a switch back to one of them commits a visibility change, not a
 * mount. A hidden view keeps its state and DOM but runs no effects, so it holds
 * no stream, presence or polling, and does not claim the tab's runtime; showing
 * it runs them again. Its transcript is held from outside the `<Activity>`
 * (`KeptSessionLog`), so every page it had read is still there when it is shown;
 * the log goes when the view is dropped from the kept ones. Its drive scope sits
 * inside the `<Activity>`, before the view: shown, a drive path resolves against
 * its session's mounts before any of its file reads, even while the `[sessionId]`
 * segment still loads; hidden, it resolves against none.
 *
 * `children` is the `[sessionId]` segment (its layout owns the tab title). This
 * layout sits in the URL-neutral `(detail)` group, so the session list at
 * `/sessions` never loads the view's code; leaving the session routes unmounts
 * every kept view.
 */
export default function SessionsLayout({ children }: { children: ReactNode }) {
  const { id: projectId, sessionId } = useParams<{ id: string; sessionId?: string }>();
  const [kept, setKept] = useState<KeptSessionViews>({ ids: [], recency: [] });
  // Adjusted during render, so the destination view mounts in the same commit
  // as the navigation that opened it.
  if (sessionId && kept.recency[0] !== sessionId) setKept(showSessionView(kept, sessionId));
  return (
    <>
      {children}
      {kept.ids.map((id) => (
        <Fragment key={id}>
          <KeptSessionLog sessionId={id} />
          <Activity mode={id === sessionId ? 'visible' : 'hidden'}>
            <SessionDriveFilesScope projectId={projectId} sessionId={id} />
            <ProjectSessionRoute projectId={projectId} sessionId={id} />
          </Activity>
        </Fragment>
      ))}
    </>
  );
}

function KeptSessionLog({ sessionId }: { sessionId: string }) {
  useRetainSessionLog(sessionId);
  return null;
}
