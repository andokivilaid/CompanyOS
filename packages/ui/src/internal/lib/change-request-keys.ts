import type { ChangeRequestStatus } from '@kortix/sdk';

export const changeRequestKeys = {
  all: ['project-files', 'change-requests'] as const,
  /** Project-scoped, status-agnostic prefix — every CR list/detail/diff/preview
   *  for one project, regardless of status. Used for "something about this
   *  project's CRs changed" invalidation; `all` above is unscoped (every
   *  project) and too broad for that. */
  project: (projectId: string) => ['project-files', 'change-requests', projectId] as const,
  /** Every status bucket for one project — the prefix `list` nests under. */
  listScope: (projectId: string) =>
    ['project-files', 'change-requests', projectId, 'list'] as const,
  list: (projectId: string, status: ChangeRequestStatus | 'all') =>
    ['project-files', 'change-requests', projectId, 'list', status] as const,
  /** One session's change requests, every status. Nested under `listScope`,
   *  so each project and list invalidation reaches it as well. */
  sessionList: (projectId: string, sessionId: string) =>
    ['project-files', 'change-requests', projectId, 'list', 'session', sessionId] as const,
  /** The sidebar's newest change requests (every status), nested under `listScope`. */
  sidebarRecent: (projectId: string) =>
    ['project-files', 'change-requests', projectId, 'list', 'recent'] as const,
  detail: (projectId: string, crId: string) =>
    ['project-files', 'change-requests', projectId, crId] as const,
  diff: (projectId: string, crId: string) =>
    ['project-files', 'change-requests', projectId, crId, 'diff'] as const,
  preview: (projectId: string, crId: string) =>
    ['project-files', 'change-requests', projectId, crId, 'merge-preview'] as const,
};
