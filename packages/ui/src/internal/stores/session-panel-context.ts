'use client';

import { createContext, useContext } from 'react';
import type { Detail } from '../../session/panel/easy/detail-view';
import type { OpenSource } from '../../session/panel/session-panel-provider';
import type { deriveContext, OutputItem, TurnSource } from '../../session/panel/shared/derive-panels';

export interface SessionPanelValue {
  sessionId: string;
  projectId?: string;
  projectSessionId?: string;
  /** The session's computer is still starting (the boot shell). Tool cards
   *  draw their chrome around a status body until it is up. */
  booting?: boolean;

  /** Card data — everything the floating overlay renders. */
  files: OutputItem[];
  context: ReturnType<typeof deriveContext>;
  /** Every web page the session read (`deriveTurnSources`): the Sources card. */
  sources: TurnSource[];
  apps: OutputItem[];
  /** The session works now: lists that poll (Background tasks) poll faster. */
  isSessionBusy: boolean;

  /** Detail-panel state — everything the side panel renders. */
  detail: Detail | null;
  terminalOpen: boolean;
  terminalSwap: boolean;

  openDetail: (next: Detail) => void;
  handleOpenOutput: (output: OutputItem, siblings?: OutputItem[], source?: OpenSource) => void;
  closeDetail: () => void;
  openTerminal: () => void;
  closeTerminal: () => void;
  openBrowser: (target?: { url?: string; title?: string; sandboxId?: string }) => void;
  openFiles: (changes?: boolean) => void;
  openAudit: () => void;
  openReminders: () => void;
  openDesktop: () => void;
}

/**
 * Exported so a test can inject a stub value and render the cards (or
 * `ActionPanel`) without standing up the whole provider — which pulls in the
 * sandbox proxy, react-query and four stores for behavior those tests are not
 * about. That seam is the main practical dividend of hoisting the state here.
 */
export const SessionPanelContext = createContext<SessionPanelValue | null>(null);

/**
 * The panel value, or null outside a provider.
 *
 * Optional on purpose, exactly as `useOptionalSidebar` is: `SessionChat` has a
 * second call site in `legacy-subagent-chat.tsx` that renders it read-only and
 * OUTSIDE `SessionLayout`. The floating overlay self-gates to null there rather
 * than every call site having to know which tree it is in.
 */
export function useOptionalSessionPanel(): SessionPanelValue | null {
  return useContext(SessionPanelContext);
}
