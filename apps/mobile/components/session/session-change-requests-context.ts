/**
 * What a session's change request rows read besides their Review item: the
 * request itself (its `merge_mode`, `auto_merge` and `revert`), whether the
 * viewer may merge, and how to ask for a Revert. `SessionChangeRequestsProvider`
 * supplies it once per thread, so the memoized turns between the page and the
 * rows carry no extra props.
 */
import * as React from 'react';
import type { ChangeRequest } from '@kortix/sdk';

export interface SessionChangeRequestsValue {
  /** The request behind a row, by `cr_id`, once the session's list loaded. */
  recordOf: (crId: string) => ChangeRequest | undefined;
  /** project.write + project.gitops.merge: the merge's gate, and Revert's. */
  canMerge: boolean;
  /** Opens the confirm dialog for one merged request. */
  requestRevert: (cr: ChangeRequest) => void;
}

export const SessionChangeRequestsContext = React.createContext<SessionChangeRequestsValue | null>(null);
