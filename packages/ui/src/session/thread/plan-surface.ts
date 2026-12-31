'use client';

/**
 * Which surface draws the session plan, as a hook both surfaces read.
 *
 * There are two candidates and they must never both mount: `PlanPanelCard` in
 * the Easy panel's card column, and the plan card under a user message in the
 * transcript. `turn/plan-anchor.ts`'s `planBelongsToChat` holds the rule —
 * desktop is always the panel, mobile is always the chat, and the panel's
 * visibility does not enter into it. Read that function's header before
 * changing anything here; the desktop fallback was removed on purpose.
 *
 * ONE hook, not a predicate copied into each consumer. `session-chat.tsx` and
 * `easy-panel.tsx` each calling `useIsMobile()` separately is how the two
 * surfaces last disagreed; reading one hook means the two answers are the same
 * answer by construction.
 */

import { createContext, useContext, type ComponentType } from 'react';

import { useIsMobile } from '../../internal/hooks';

import { planBelongsToChat } from '../turn/plan-anchor';

/**
 * A host with no Easy panel beside the session (the Agent's panel of tabs)
 * says how the plan is drawn, and the transcript shows it at the end of the
 * response, under the live line. Null: the rule above.
 */
export const TranscriptPlanContext = createContext<ComponentType<{ sessionId: string }> | null>(null);

/**
 * True when the TRANSCRIPT owns the plan, false when the Easy panel does.
 *
 * Subscribes to viewport width and the host, and nothing else. It deliberately does NOT read
 * `isActionPanelOpen` / `isSidePanelOpen` / `panelMode`: those made the plan
 * hop surfaces on every panel toggle, and they also re-rendered the whole
 * transcript each time one of them changed.
 * @deprecated Renders an OpenCode-only tool or todo list (pi has none). Only a transcript OpenCode wrote holds one; this keeps it readable. No new code.
 */
export function usePlanInChat(): boolean {
  const hosted = useContext(TranscriptPlanContext) !== null;
  return planBelongsToChat({ isMobile: useIsMobile() }) || hosted;
}
