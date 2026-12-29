'use client';

import { deriveTurnSources, getSessionLogPage, sessionLogShowGroupCall, toolKind, type Artifact, type ToolCallBlock } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';

import { getFileCategory } from '../../files/viewer/preview-policy';

/** The newest messages of the session's log read for what it made. */
const LOG_LIMIT = 200;
/** How often a session that works is read again. */
const LIVE_MS = 20_000;

/** What a session has to show for its work, from its log: the files it handed over, pictures apart, and the pages it read. */
export interface LogOutput {
  images: string[];
  files: string[];
  sources: number;
}

export const NO_OUTPUT: LogOutput = { images: [], files: [], sources: 0 };

/** Each file once, in the order it was shown. Pure. */
export function logOutput(calls: readonly ToolCallBlock[]): LogOutput {
  const shows = calls.filter((call) => toolKind(call.name) === 'show' && call.status !== 'error');
  const input = shows.length > 0 ? (sessionLogShowGroupCall(shows).input as { items?: { path?: string; status?: string }[] } | undefined) : undefined;
  const paths = new Set((input?.items ?? []).flatMap((item) => (item.path?.trim() && (!item.status || item.status === 'ready') ? [item.path.trim()] : [])));
  const images: string[] = [];
  const files: string[] = [];
  for (const path of paths) (getFileCategory(path) === 'image' ? images : files).push(path);
  return { images, files, sources: deriveTurnSources(calls).length };
}

/** A session's artifacts and output. Read while something on screen shows them. */
export function useSessionMade(projectId: string, sessionId: string, live: boolean): { artifacts: Artifact[]; output: LogOutput } {
  const artifacts = useArtifacts(projectId, { session_id: sessionId, limit: 6 });
  const output = useQuery({
    queryKey: ['session-output', projectId, sessionId],
    queryFn: async () => {
      const page = await getSessionLogPage(projectId, sessionId, { limit: LOG_LIMIT });
      return logOutput((page?.messages ?? []).flatMap((message) => message.blocks.flatMap((block) => (block.type === 'tool_call' ? [block] : []))));
    },
    staleTime: 15_000,
    refetchInterval: live ? LIVE_MS : false,
    retry: false,
  });
  // A new filter keeps the last list until its own arrives: never another session's artifacts.
  return { artifacts: artifacts.isPlaceholderData ? [] : (artifacts.data ?? []), output: output.data ?? NO_OUTPUT };
}
