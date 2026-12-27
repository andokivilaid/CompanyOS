/**
 * The connect hand-off for a chat that is not `SessionPage`: the Agent chat.
 * It mounts the one `ConnectorAuthSheet` and gives every connect card under it
 * the context that opens it.
 */
import * as React from 'react';

import type { SheetRef } from '@/components/kortix/sheet';
import { ConnectorAuthSheet } from './ConnectorAuthSheet';
import {
  ConnectorHandoffContext,
  type ConnectorHandoffApi,
  type ConnectorHandoffRequest,
} from './tool/shared/connector-handoff-context';

export function ConnectorHandoffProvider({ projectId, children }: { projectId: string; children: React.ReactNode }) {
  const sheetRef = React.useRef<SheetRef>(null);
  const [request, setRequest] = React.useState<ConnectorHandoffRequest | null>(null);
  const api = React.useMemo<ConnectorHandoffApi>(
    () => ({
      projectId,
      requestConnect: (next) => {
        setRequest(next);
        sheetRef.current?.open();
      },
    }),
    [projectId],
  );
  return (
    <ConnectorHandoffContext.Provider value={api}>
      {children}
      <ConnectorAuthSheet ref={sheetRef} request={request} />
    </ConnectorHandoffContext.Provider>
  );
}

/** The session that wrote what is inside: a sign-in started there tells that session. */
export function ConnectorHandoffSession({ sessionId, children }: { sessionId: string | null; children: React.ReactNode }) {
  const parent = React.useContext(ConnectorHandoffContext);
  const api = React.useMemo(() => (parent ? { ...parent, sessionId } : null), [parent, sessionId]);
  return <ConnectorHandoffContext.Provider value={api}>{children}</ConnectorHandoffContext.Provider>;
}
