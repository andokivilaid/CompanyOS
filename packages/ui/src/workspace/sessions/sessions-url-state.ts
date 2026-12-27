import { canonicalAgentName } from '@kortix/shared';
import type { ProjectSession, SessionBoardState } from '@kortix/sdk';

import type { SessionSourceFilter, SessionStatusFilter } from '../../session/actions/session-label';
import type { SessionAccessFilter } from './session-owner-filters';

export type StartedByTab = 'all' | 'me' | 'others' | 'automated';
export type SessionsTab = StartedByTab | 'archived' | 'deleted';
export type SessionsLayout = 'list' | 'board';

const VALID_TABS = new Set<string>(['all', 'me', 'others', 'automated', 'archived', 'deleted']);
const VALID_STATUSES = new Set<string>(['running', 'done', 'stopped', 'failed', 'legacy']);
const VALID_SOURCES = new Set<string>([
  'shared',
  'slack',
  'telegram',
  'discord',
  'teams',
  'email',
  'phone',
  'schedule',
  'webhook',
  'event',
  'manual',
]);
const VALID_ACCESS = new Set<string>(['private', 'restricted', 'project']);
const VALID_BOARD_STATES = new Set<string>([
  'working',
  'needs_input',
  'idle',
  'completed',
  'failed',
  'stopped',
]);

export interface SessionsUrlState {
  layout: SessionsLayout;
  tab: SessionsTab;
  q: string;
  statuses: SessionStatusFilter[];
  sources: SessionSourceFilter[];
  owners: string[];
  access: SessionAccessFilter[];
  labels: string[];
  agent: string | null;
  boardState: SessionBoardState | null;
}

function parseList<T extends string>(raw: string | null, allow?: ReadonlySet<string>): T[] {
  if (!raw) return [];
  const out: T[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (allow && !allow.has(trimmed)) continue;
    if (!out.includes(trimmed as T)) out.push(trimmed as T);
  }
  return out;
}

/** Read all Sessions page view & filter state from URLSearchParams.
 *  Backwards-compatible with legacy `?view=archived` and `?view=deleted` links. */
export function parseSessionsUrlState(
  searchParams: Pick<URLSearchParams, 'get' | 'getAll'> | null | undefined,
): SessionsUrlState {
  const view = searchParams?.get('view') ?? null;
  const tabParam = searchParams?.get('tab') ?? null;
  const layout: SessionsLayout = view === 'board' ? 'board' : 'list';

  let tab: SessionsTab = 'all';
  if (tabParam && VALID_TABS.has(tabParam)) {
    tab = tabParam as SessionsTab;
  } else if (view === 'archived' || view === 'deleted') {
    tab = view;
  }

  const q = searchParams?.get('q') ?? '';
  const statuses = parseList<SessionStatusFilter>(searchParams?.get('status') ?? null, VALID_STATUSES);
  const sources = parseList<SessionSourceFilter>(searchParams?.get('source') ?? null, VALID_SOURCES);
  const owners = parseList<string>(searchParams?.get('owner') ?? null);
  const access = parseList<SessionAccessFilter>(searchParams?.get('access') ?? null, VALID_ACCESS);
  const labels = searchParams?.getAll('label').filter(Boolean) ?? [];
  const agentRaw = searchParams?.get('agent')?.trim() ?? '';
  const agent = canonicalAgentName(agentRaw || null);
  const stateRaw = searchParams?.get('state')?.trim() ?? '';
  const boardState = VALID_BOARD_STATES.has(stateRaw) ? (stateRaw as SessionBoardState) : null;

  return { layout, tab, q, statuses, sources, owners, access, labels, agent, boardState };
}

export interface SessionsUrlPatch {
  layout?: SessionsLayout;
  tab?: SessionsTab;
  q?: string;
  statuses?: readonly SessionStatusFilter[];
  sources?: readonly SessionSourceFilter[];
  owners?: readonly string[];
  access?: readonly SessionAccessFilter[];
  labels?: readonly string[];
  agent?: string | null;
  boardState?: SessionBoardState | null;
}

function setOrDelete(params: URLSearchParams, key: string, value: string | null | undefined) {
  if (value && value.trim()) params.set(key, value.trim());
  else params.delete(key);
}

function setListOrDelete(params: URLSearchParams, key: string, values: readonly string[] | undefined) {
  if (values === undefined) return;
  if (values.length > 0) params.set(key, values.join(','));
  else params.delete(key);
}

/** Merge a partial update into the existing query string, preserving unrelated params. */
export function patchSessionsUrlSearch(currentSearch: string, patch: SessionsUrlPatch): string {
  const params = new URLSearchParams(currentSearch);

  if (patch.layout !== undefined) {
    if (patch.layout === 'board') {
      params.set('view', 'board');
    } else if (params.get('view') === 'board') {
      params.delete('view');
    }
  }

  if (patch.tab !== undefined) {
    // Normalize legacy `?view=archived|deleted` into `?tab=...`.
    const currentView = params.get('view');
    if (currentView === 'archived' || currentView === 'deleted') params.delete('view');
    if (patch.tab === 'all') params.delete('tab');
    else params.set('tab', patch.tab);
  }

  if (patch.q !== undefined) setOrDelete(params, 'q', patch.q);
  setListOrDelete(params, 'status', patch.statuses);
  setListOrDelete(params, 'source', patch.sources);
  setListOrDelete(params, 'owner', patch.owners);
  setListOrDelete(params, 'access', patch.access);
  if (patch.labels !== undefined) {
    params.delete('label');
    for (const label of patch.labels) params.append('label', label);
  }
  if (patch.agent !== undefined) setOrDelete(params, 'agent', patch.agent);
  if (patch.boardState !== undefined) setOrDelete(params, 'state', patch.boardState);

  return params.toString();
}

/** Match a single agent filter (case-insensitive against agent_name or agent_handle). */
export function matchesAgentFilter(
  session: Pick<ProjectSession, 'agent_name' | 'agent_handle'>,
  agent: string | null | undefined,
): boolean {
  if (!agent) return true;
  const target = canonicalAgentName(agent.toLowerCase());
  return (
    canonicalAgentName(session.agent_name?.toLowerCase()) === target ||
    canonicalAgentName(session.agent_handle?.toLowerCase()) === target
  );
}
