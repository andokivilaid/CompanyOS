import type { GrantRequest, NeedsYouItem, NeedsYouResponse } from '@kortix/sdk';
import { agentDisplayName } from '@kortix/shared';

/** `?id=request:<request id>`: an access request open on the Review page. */
export const ACCESS_REQUEST_PREFIX = 'request:';
/** `?id=join:<request id>`: a person's request to join the workspace. */
export const JOIN_REQUEST_PREFIX = 'join:';

export const isRequestId = (id: string | null | undefined): boolean =>
  !!id && (id.startsWith(ACCESS_REQUEST_PREFIX) || id.startsWith(JOIN_REQUEST_PREFIX));

/** The Review id of an access or join request in the needs-you feed; null for anything else. A session's request is that session's ask. */
export function requestIdOf(item: Pick<NeedsYouItem, 'id' | 'session_id'>): string | null {
  if (item.id.startsWith(JOIN_REQUEST_PREFIX)) return item.id;
  const grant = 'ask:grant:';
  return item.id.startsWith(grant) && !item.session_id ? ACCESS_REQUEST_PREFIX + item.id.slice(grant.length) : null;
}

type RequestRow = ReturnType<typeof accessRequestRows>[number];

/**
 * The requests of the needs-you feed as rows: the server decides which ones
 * wait on this viewer. An access request shows as `named` has it: the list that
 * also draws its Approve and Deny. A partial feed (a store failed, or more items than one
 * page) also keeps the requests it does not list.
 */
export function feedRequestRows(
  feed: Pick<NeedsYouResponse, 'items' | 'failed_sources' | 'next_cursor'>,
  named: readonly RequestRow[],
): RequestRow[] {
  const byId = new Map(named.map((row) => [row.id, row]));
  const rows = feed.items.flatMap((item) => {
    const id = requestIdOf(item);
    if (!id) return [];
    if (id.startsWith(JOIN_REQUEST_PREFIX)) return [{ id, title: item.title, agent: null, askedAt: item.created_at }];
    return byId.get(id) ?? [];
  });
  if (!feed.next_cursor && !feed.failed_sources?.includes('asks')) return rows;
  const listed = new Set(rows.map((row) => row.id));
  return [...rows, ...named.filter((row) => !listed.has(row.id))];
}

/**
 * The access requests that wait on the viewer and no session carries. A
 * request a session made is already in the list as that session's ask, and the
 * viewer's own request waits on someone else. `t` reads `grantRequests`.
 */
export function accessRequestRows(
  requests: readonly GrantRequest[],
  viewerId: string | null | undefined,
  t: (key: string, values?: Record<string, string>) => string,
) {
  return requests
    .filter((r) => r.status === 'open' && !r.session_id && !(r.requester_type === 'user' && !!viewerId && r.requester_user_id === viewerId))
    .map((r) => {
      const agent = r.requester_type === 'agent' ? r.agent_name : null;
      const type = t(`types.${r.resource_type}`);
      // A folder is `<drive id>:<path>`: the path is what a person recognises.
      const resource =
        r.resource_type === 'folder'
          ? t('resourceLevel', { type, id: r.resource_id.slice(r.resource_id.indexOf(':') + 1) || '/', level: t(`levels.${r.level}`) })
          : t('resource', { type, id: r.resource_name || r.resource_id });
      const who = agent ? agentDisplayName(agent) : (r.requester_name ?? t('member'));
      return { id: `${ACCESS_REQUEST_PREFIX}${r.request_id}`, title: t('rowTitle', { who, resource }), agent, askedAt: r.asked_at };
    });
}
