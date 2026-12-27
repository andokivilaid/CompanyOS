/**
 * What a box row keeps about a switch of its session's agent (KRTX-5912). The
 * box holds the config and the default agent it was created with, so the row
 * says which agent it was switched to and whether it loaded it. No message
 * reaches the box before it did (`loadSwitchedAgent`), and one that names no
 * agent names the session's.
 */
export const SWITCHED_AGENT_KEY = 'switchedAgent';

export interface SwitchedAgent {
  name: string;
  loaded: boolean;
}

/** The mark in a box row's metadata, or null: no switch ever reached this box. */
export function switchedAgentOf(metadata: unknown): SwitchedAgent | null {
  const mark = (metadata as Record<string, SwitchedAgent | undefined> | null)?.[SWITCHED_AGENT_KEY];
  return mark ?? null;
}
