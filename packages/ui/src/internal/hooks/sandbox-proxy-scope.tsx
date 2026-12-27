'use client';

import { useWorkspaceSession } from '@kortix/sdk/react';
import { createContext, type ReactNode } from 'react';

import type { FileOwner } from '../stores/file-preview-store';

// null means the ordinary active proxy; an empty ID means an embedded session
// whose own address has not resolved. It must not borrow the active proxy.
export const SandboxProxyIdContext = createContext<string | null>(null);

export function SandboxProxyScope({ projectId, sessionId, children }: FileOwner & { children: ReactNode }) {
  const row = useWorkspaceSession(projectId, sessionId);
  const sandboxId = row.data?.sandbox_url?.match(/\/p\/([^/]+)\//)?.[1] ?? '';
  return <SandboxProxyIdContext.Provider value={sandboxId}>{children}</SandboxProxyIdContext.Provider>;
}
