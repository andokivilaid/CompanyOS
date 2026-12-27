'use client';

/**
 * Add connector opened from an agent's page: every way in comes back to that
 * page with the new connector turned on for the agent (`?grant=<slug>`),
 * instead of ending on the connector's own page.
 */

import { createContext, useContext } from 'react';

import { agentHref } from '../../internal/lib/capability-tab-routes';
import { agentLocationHref } from '../agents/agent-tabs';

export interface AddForAgent {
  /** The agent's display name. */
  agent: string;
  /** Its name in kortix.yaml: which agent a new account is shared with. */
  agentName: string;
  /** The agent's Connectors page, with this connector to turn on: where a sign-in returns. */
  href: (slug: string) => string;
  /** Turn the connector on in place, on the page that opened the dialog. */
  turnOn: (slug: string) => void;
  /** The agent has this connector on (unsaved edits included). */
  isOn: (slug: string) => boolean;
}

export const AddForAgentContext = createContext<AddForAgent | null>(null);

export function useAddForAgent(): AddForAgent | null {
  return useContext(AddForAgentContext);
}

/** An agent's Connectors page with one connector to turn on. */
export function agentGrantHref(projectId: string, agent: string, slug: string): string {
  return `${agentLocationHref(agentHref(projectId, agent), 'access', 'connectors')}&grant=${encodeURIComponent(slug)}`;
}

/**
 * A grant this browser started for an agent: written when a person opens
 * Connect (or Add connector) on the agent's page, consumed once on the way
 * back. The link's `?grant=` only names which connector came back: without
 * this record nothing is given, and the level is the one picked here, never
 * one from the URL. A crafted link alone grants nothing.
 */
export interface PendingAgentGrant {
  projectId: string;
  agentName: string;
  /** The connector, or null when Add connector was opened (any connector it adds). */
  slug: string | null;
  level: 'read' | 'full' | 'base';
}

const PENDING_GRANT_KEY = 'kortix.pending-agent-grant';
const PENDING_GRANT_TTL_MS = 30 * 60_000;

export function rememberPendingAgentGrant(grant: PendingAgentGrant): void {
  try {
    window.sessionStorage.setItem(PENDING_GRANT_KEY, JSON.stringify({ ...grant, at: Date.now() }));
  } catch {
    // Storage blocked: the return gives nothing, and the person gives the account on the page.
  }
}

/** The pending grant for this agent and connector, removed as it is read; null when there is none. */
export function takePendingAgentGrant(projectId: string, agentName: string, slug: string): PendingAgentGrant | null {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(PENDING_GRANT_KEY);
    window.sessionStorage.removeItem(PENDING_GRANT_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const pending = JSON.parse(raw) as PendingAgentGrant & { at?: number };
    const fresh = typeof pending.at === 'number' && Date.now() - pending.at < PENDING_GRANT_TTL_MS;
    const level = pending.level === 'full' || pending.level === 'base' ? pending.level : 'read';
    if (!fresh || pending.projectId !== projectId || pending.agentName !== agentName) return null;
    if (pending.slug !== null && pending.slug !== slug) return null;
    return { projectId, agentName, slug, level };
  } catch {
    return null;
  }
}
