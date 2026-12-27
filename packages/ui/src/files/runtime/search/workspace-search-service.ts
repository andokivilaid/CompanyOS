import { createWorkspaceSearchClient } from '@kortix/sdk/workspace-search';
import { getRuntimeCacheKey } from '@kortix/sdk/react';
import { findFilesOf, listFilesOf } from '../../../internal/files/runtime-files';
import { currentFilesScope, type DriveFilesScope, filesScopeId } from '../../../internal/files/session-drive-files';
import { filesScopeKey } from '../hooks/use-files-scope';

type SearchClient = ReturnType<typeof createWorkspaceSearchClient>;

/**
 * A search client whose index is cached under `key` and reads only `owner`'s
 * workspace: a Workspace Volume never asks the runtime, which can be another
 * session's computer, and a session switch mid-search stops its reads there
 * instead of adding another session's paths. `bind` swaps in the scope the
 * page opened under the same key since.
 */
function boundSearch(key: string) {
  let owner: DriveFilesScope | null = null;
  const search = createWorkspaceSearchClient(
    {
      listFiles: (path) => listFilesOf(owner, path),
      findFiles: (query, options) => findFilesOf(owner, query, options),
    },
    () => key,
  );
  return {
    search,
    bind: (next: DriveFilesScope | null) => {
      owner = next;
    },
  };
}

/**
 * One search client, and so one cached index, per files scope: the open
 * session, else the runtime. The runtime URL alone can be shared by two
 * sessions (the empty one, a self-hosted default sandbox, a stale one), and a
 * stopped session lists its own Workspace Volume, so a runtime-keyed index
 * answered session B with session A's paths.
 */
const clients = new Map<string, ReturnType<typeof boundSearch>>();

function searchClient(): SearchClient {
  const key = filesScopeKey(getRuntimeCacheKey(), filesScopeId());
  const client = clients.get(key) ?? boundSearch(key);
  clients.set(key, client);
  client.bind(currentFilesScope());
  return client.search;
}

export const searchWorkspaceFileEntries: SearchClient['searchWorkspaceFileEntries'] = (query, options) =>
  searchClient().searchWorkspaceFileEntries(query, options);
export const searchWorkspaceFilePaths: SearchClient['searchWorkspaceFilePaths'] = (query, options) =>
  searchClient().searchWorkspaceFilePaths(query, options);
export const searchWorkspaceFiles: SearchClient['searchWorkspaceFiles'] = (query, limit) => searchClient().searchWorkspaceFiles(query, limit);
