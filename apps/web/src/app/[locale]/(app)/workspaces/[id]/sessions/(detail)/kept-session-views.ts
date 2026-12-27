/** How many opened session views stay mounted: the visible one and the last ones before it. */
export const KEPT_SESSION_VIEWS = 3;

export interface KeptSessionViews {
  /** Render order: the order the views were first opened, so no mounted view ever moves in the DOM. */
  ids: readonly string[];
  /** Most recently shown first; the last one is evicted when a new session opens. */
  recency: readonly string[];
}

/** `kept` after `sessionId` is shown: it joins (or moves to the front of) the recency list. */
export function showSessionView(kept: KeptSessionViews, sessionId: string): KeptSessionViews {
  const recency = [sessionId, ...kept.recency.filter((id) => id !== sessionId)].slice(0, KEPT_SESSION_VIEWS);
  const ids = kept.ids.filter((id) => recency.includes(id));
  return { ids: ids.includes(sessionId) ? ids : [...ids, sessionId], recency };
}
