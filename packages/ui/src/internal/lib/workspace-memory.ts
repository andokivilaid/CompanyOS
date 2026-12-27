'use client';

import { useFeatureFlags } from '@kortix/sdk/react';

/** What the workspace memory screen does for one project. */
export interface WorkspaceMemoryAccess {
  /**
   * `memory`: the page loads the layer `company`. `unavailable`: `config_volume`
   * is off, so the layer does not exist (the API answers 404 with `chat` on as
   * well), and the page says so and loads nothing. `loading`: the project row
   * has not answered.
   */
  page: 'loading' | 'memory' | 'unavailable';
  /** The palette's memory search: `chat` reads channel layers, `config_volume` the layer `company`. */
  search: boolean;
  /** The sidebar row: the only entry to the page when `chat` is off. */
  row: boolean;
}

/** The pure half of {@link useWorkspaceMemory}, over the project's flags. Fail-closed while loading. */
export function resolveWorkspaceMemory(
  flags: { chat?: boolean; config_volume?: boolean },
  isLoading: boolean,
): WorkspaceMemoryAccess {
  if (isLoading) return { page: 'loading', search: false, row: false };
  const chat = flags.chat === true;
  const volume = flags.config_volume === true;
  return { page: volume ? 'memory' : 'unavailable', search: chat || volume, row: volume };
}

/** @deprecated Use the Files surface. Kept for hosts with legacy navigation. */
export function useWorkspaceMemory(projectId: string | null | undefined): WorkspaceMemoryAccess {
  const { flags, isLoading } = useFeatureFlags(projectId);
  return resolveWorkspaceMemory(flags, isLoading);
}
