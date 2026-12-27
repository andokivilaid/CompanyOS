import { useFeatureFlag } from '@kortix/sdk/react';
import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR, WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';

/** Where a workspace's shared memory is in Files: the wiki, and the agents' pages in it. */
interface MemoryFolders { v2: boolean; wiki: string; agents: string }

// Files replaces the legacy workspace Memory page even before the v2 stores are enabled.
export function useFilesMemory(projectId: string | null | undefined): MemoryFolders & { enabled: boolean } {
  const configVolume = useFeatureFlag(projectId, 'config_volume').enabled;
  const v2 = useFeatureFlag(projectId, 'memory_v2').enabled;
  const oneTree = useFeatureFlag(projectId, 'config_one_tree').enabled;
  const wiki = oneTree ? WORKSPACE_MEMORY_FOLDER_DIR : `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`;
  return { enabled: configVolume || v2, v2, wiki, agents: `${wiki}/agents` };
}

export function isMemoryShortcut(path: string, personal: string | null, { v2, wiki, agents }: MemoryFolders): boolean {
  return path === wiki || (v2 && path === agents) || (!!personal && path === `${personal}/Memory`);
}

/** Keep Markdown and the legacy layer's other text pages editable in Files. */
export function isMemoryTextPage(path: string, personal: string | null, wiki: string): boolean {
  return /\.(?:md|markdown|txt)$/i.test(path) && (path.startsWith(`${wiki}/`) || (!!personal && path.startsWith(`${personal}/Memory/`)));
}
