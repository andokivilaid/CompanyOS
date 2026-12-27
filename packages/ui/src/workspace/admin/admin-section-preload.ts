import {
  getModelDefaults,
  getProjectDetail,
  getProjectModelPicker,
  listConnectors,
  listApps,
  listProjectBranches,
  listProjectSandboxTemplates,
  listProjectSecrets,
  listProjectSnapshots,
  listProjectTriggers,
} from '@kortix/sdk';
import { contract, FRESHNESS, qk } from '@kortix/sdk/react';
import type { QueryClient } from '@tanstack/react-query';

/**
 * Shared dynamic-import loaders for every lazy section in `ProjectAdminDashboard`.
 * Keeping the loaders in one map lets hover/pointerdown intent in both the
 * desktop sidebar rail (`WorkspaceSettingsSidebarNav`) and mobile strip
 * (`RailTrigger`) warm the exact same chunk before click, eliminating the
 * Suspense skeleton flash when switching Workspace settings tabs.
 */
export const ADMIN_RESOURCE_LOADERS = {
  agents: () => import('../../customize/agents/agents-page'),
  connectors: () => import('../../customize/connectors/connectors-page'),
  skills: () => import('../../customize/skills/skills-page'),
  drives: () => import('../../customize/agents/agent-drives-section'),
  triggers: () => import('../../customize/triggers/triggers-page'),
  events: () => import('../../customize/triggers/events/events-page'),
  evals: () => import('../../customize/evals/evals-page'),
  'eval-datasets': () => import('../../customize/evals/eval-datasets-page'),
  'eval-tasks': () => import('../../customize/evals/eval-tasks-page'),
  'eval-jobs': () => import('../../customize/evals/eval-jobs-page'),
  models: () => import('../../customize/models/models-page'),
  secrets: () => import('../../customize/secrets/secrets-page'),
  repo: () => import('../layout/project-files-view'),
} as const;

export const ADMIN_SETTINGS_LOADERS = {
  general: () => import('../../customize/settings/tabs/general-tab'),
  'danger-zone': () => import('../../customize/settings/tabs/general-tab'),
  git: () => import('../../customize/sections/view/git-view'),
  sandbox: () =>
    Promise.all([
      import('../../customize/settings/tabs/sandbox-tab'),
      import('../../customize/settings/tabs/snapshots-tab'),
    ]),
  'feature-flags': () => import('../../customize/settings/tabs/experimental-tab'),
  versions: () => import('../../customize/sections/view/config-versions-view'),
} as const;

const preloadedSections = new Set<string>();

/** Preload the JS chunk for a Workspace settings section once on intent. */
export function preloadAdminSectionChunk(sectionKey: string): void {
  if (preloadedSections.has(sectionKey)) return;
  const loader =
    (ADMIN_RESOURCE_LOADERS as Record<string, (() => Promise<unknown>) | undefined>)[sectionKey] ??
    (ADMIN_SETTINGS_LOADERS as Record<string, (() => Promise<unknown>) | undefined>)[sectionKey];
  if (!loader) return;
  preloadedSections.add(sectionKey);
  void loader().catch(() => {
    // Allow retry if a transient network/chunk error occurred during hover.
    preloadedSections.delete(sectionKey);
  });
}

const PREFETCH_GC_MS = 30 * 60_000;

/**
 * Warm the primary React Query cache entries for a Workspace settings section
 * on hover/pointerdown. Uses the exact keys and freshness contracts the section
 * reads, so `prefetchQuery` is a no-op whenever the entry is already fresh.
 */
export function prefetchAdminSectionData(
  queryClient: QueryClient,
  projectId: string,
  sectionKey: string,
): void {
  if (!projectId) return;
  const config = { ...contract('config'), gcTime: PREFETCH_GC_MS };

  switch (sectionKey) {
    case 'secrets':
      void queryClient.prefetchQuery({
        queryKey: qk.project.secrets(projectId),
        queryFn: () => listProjectSecrets(projectId),
        ...config,
      });
      break;
    case 'connectors':
      void queryClient.prefetchQuery({
        queryKey: qk.project.connectors(projectId),
        queryFn: () => listConnectors(projectId, { includeSchemas: false }),
        ...contract(FRESHNESS.connectors),
        gcTime: PREFETCH_GC_MS,
      });
      break;
    case 'triggers':
      void queryClient.prefetchQuery({
        queryKey: qk.project.triggers(projectId),
        queryFn: () => listProjectTriggers(projectId),
        ...config,
      });
      break;
    case 'models':
      void queryClient.prefetchQuery({
        queryKey: qk.project.modelPicker(projectId),
        queryFn: () => getProjectModelPicker(projectId),
        ...config,
      });
      void queryClient.prefetchQuery({
        queryKey: ['model-defaults', projectId],
        queryFn: () => getModelDefaults(projectId),
        staleTime: 30_000,
        gcTime: PREFETCH_GC_MS,
      });
      break;
    case 'apps':
      void queryClient.prefetchQuery({
        queryKey: qk.project.apps(projectId),
        queryFn: () => listApps(projectId),
        ...contract('inventory'),
        gcTime: PREFETCH_GC_MS,
      });
      break;
    case 'git':
      void queryClient.prefetchQuery({
        queryKey: qk.project.branches(projectId),
        queryFn: () => listProjectBranches(projectId, { includeSessionBranches: false }),
        ...config,
      });
      break;
    case 'sandbox':
      void queryClient.prefetchQuery({
        queryKey: qk.project.sandboxTemplates(projectId),
        queryFn: () => listProjectSandboxTemplates(projectId),
        ...config,
      });
      void queryClient.prefetchQuery({
        queryKey: qk.project.snapshots(projectId),
        queryFn: () => listProjectSnapshots(projectId),
        ...config,
      });
      break;
    case 'general':
    case 'danger-zone':
    case 'feature-flags':
    case 'agents':
    case 'skills':
    case 'versions':
      void queryClient.prefetchQuery({
        queryKey: qk.project.detail(projectId),
        queryFn: () => getProjectDetail(projectId),
        ...config,
      });
      break;
    default:
      break;
  }
}

/** Combined chunk + data intent handler for Workspace settings rail items. */
export function prefetchAdminSection(
  queryClient: QueryClient,
  projectId: string,
  sectionKey: string,
): void {
  preloadAdminSectionChunk(sectionKey);
  prefetchAdminSectionData(queryClient, projectId, sectionKey);
}
