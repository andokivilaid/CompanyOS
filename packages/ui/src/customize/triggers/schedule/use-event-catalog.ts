'use client';

import { useWorkspaceEventCatalog } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { type EventCatalogIndex, declaredDataFields, indexEventCatalog } from './event-catalog';

/** The workspace's event catalog by type; Kortix's static list while it loads or when the server has none. */
export function useEventCatalogIndex(projectId: string | null | undefined): EventCatalogIndex {
  const catalog = useWorkspaceEventCatalog(projectId);
  return useMemo(() => indexEventCatalog(catalog.data), [catalog.data]);
}

/** The data fields the draft's event types declare, for the prompt's variable chips; empty for any other kind. */
export function useDeclaredDataFields(
  projectId: string | null | undefined,
  draft: { kind: string; logTypes: string },
): Record<string, { type: string; description: string }> {
  const catalog = useEventCatalogIndex(projectId);
  const types = draft.kind === 'log' ? draft.logTypes : '';
  return useMemo(
    () =>
      declaredDataFields(
        catalog,
        types
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean),
      ),
    [catalog, types],
  );
}
