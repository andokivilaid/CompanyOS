/**
 * SessionChangeRequestsProvider — feeds a thread's change request rows
 * (`SessionChangeRequests`) the requests behind them, whether the viewer may
 * merge, and the one Revert confirm dialog (Config Volume P1.8).
 *
 * The rows are built from Review items, which carry no `merge_mode`,
 * `auto_merge` or `revert`. This reads the session's change requests once
 * (server-filtered by session), polls while a turn runs, and reads once more
 * when the turn ends, like the Review read in `SessionPage`.
 */
import * as React from 'react';
import { REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom, type ChangeRequest } from '@kortix/sdk';
import { useCans } from '@kortix/sdk/react';

import { useSessionChangeRequestRecords } from '@/lib/projects/hooks';

import { RevertChangeRequestDialog } from './RevertChangeRequestDialog';
import { SessionChangeRequestsContext, type SessionChangeRequestsValue } from './session-change-requests-context';

interface SessionChangeRequestsProviderProps {
  projectId: string | null | undefined;
  /** The project session (`origin_session_id` of the requests it opened). */
  sessionId: string | null | undefined;
  /** A turn runs: re-read every 8 s. */
  busy: boolean;
  children: React.ReactNode;
}

export function SessionChangeRequestsProvider({ projectId, sessionId, busy, children }: SessionChangeRequestsProviderProps) {
  const records = useSessionChangeRequestRecords(projectId ?? null, sessionId, { poll: busy });
  const cans = useCans({ projectId: projectId ?? undefined }, REVIEW_CONTROL_ACTIONS);
  const canMerge = changeRequestControlsFrom(cans).canMerge;
  const [reverting, setReverting] = React.useState<ChangeRequest | null>(null);

  // One read after a turn ends catches a request merged in its last step.
  const wasBusy = React.useRef(busy);
  const refetch = records.refetch;
  React.useEffect(() => {
    if (wasBusy.current && !busy) void refetch();
    wasBusy.current = busy;
  }, [busy, refetch]);

  const byId = React.useMemo(() => {
    const map = new Map<string, ChangeRequest>();
    for (const cr of records.data ?? []) map.set(cr.cr_id, cr);
    return map;
  }, [records.data]);

  // One revert at a time. On iOS the native alert closes on the tap, so a
  // second Revert can be tapped while the first runs: it is ignored, and the
  // target stays until the revert succeeds or the user cancels. Otherwise the
  // first revert's error would show under the second request's title.
  const requestRevert = React.useCallback(
    (cr: ChangeRequest) => setReverting((current) => current ?? cr),
    [],
  );

  const value = React.useMemo<SessionChangeRequestsValue>(
    () => ({ recordOf: (crId) => byId.get(crId), canMerge, requestRevert }),
    [byId, canMerge, requestRevert],
  );

  return (
    <SessionChangeRequestsContext.Provider value={value}>
      {children}
      {projectId ? (
        <RevertChangeRequestDialog projectId={projectId} cr={reverting} onClose={() => setReverting(null)} />
      ) : null}
    </SessionChangeRequestsContext.Provider>
  );
}
