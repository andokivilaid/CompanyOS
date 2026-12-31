'use client';

import { deriveTurnSources, getSessionLogPage, sessionLogShowGroupCall, toolKind, type Artifact, type ToolCallBlock } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';

import { getFileCategory } from '../../files/viewer/preview-policy';

/** The newest messages of the session's log read for what it made. */
const LOG_LIMIT = 200;
/** How often a session that works is read again. */
const LIVE_MS = 20_000;
/** The artifacts of one session read at most. */
const ARTIFACT_LIMIT = 100;

/** What a session has to show for its work, from its log: the files it handed over, pictures apart, and the pages it read. */
export interface LogOutput {
  images: string[];
  files: string[];
  sources: number;
}

export const NO_OUTPUT: LogOutput = { images: [], files: [], sources: 0 };

const POST_COMMAND = /\bkortix\s+(?:board|chat)\s+(?:post|send)\b/;
const FILE_FLAG = /(?:^|\s)--file(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"';|&]+))/g;

/** The files a `kortix board post` hands over (`--file`), as paths of the session's computer. A path the shell builds is not known here. Pure. */
export function postedFiles(call: ToolCallBlock): string[] {
  const command = (call.input as { command?: unknown } | null | undefined)?.command;
  if (call.status === 'error' || typeof command !== 'string' || !POST_COMMAND.test(command)) return [];
  const moved = /(?:^|[;&|(]\s*|\n\s*)cd\s/.test(command);
  return [...command.matchAll(FILE_FLAG)].flatMap((match) => {
    const path = (match[1] ?? match[2] ?? match[3] ?? '').replace(/^\.\//, '');
    if (!path || /[$`*~]/.test(path) || path.startsWith('../')) return [];
    if (path.startsWith('/')) return [path];
    return moved ? [] : [`/workspace/${path}`];
  });
}

/** Each file once, in the order it was handed over: shown in the session, or posted to the chat. Pure. */
export function logOutput(calls: readonly ToolCallBlock[]): LogOutput {
  const paths = new Set(
    calls.flatMap((call) => {
      if (call.status === 'error') return [];
      if (toolKind(call.name) !== 'show') return postedFiles(call);
      const { items } = (sessionLogShowGroupCall([call]).input ?? {}) as { items?: { path?: string; status?: string }[] };
      return (items ?? []).flatMap((item) => (item.path?.trim() && (!item.status || item.status === 'ready') ? [item.path.trim()] : []));
    }),
  );
  const images: string[] = [];
  const files: string[] = [];
  for (const path of paths) (getFileCategory(path) === 'image' ? images : files).push(path);
  return { images, files, sources: deriveTurnSources(calls).length };
}

/** A session's artifacts and output. Read while something on screen shows them. */
export function useSessionMade(projectId: string, sessionId: string, live: boolean): { artifacts: Artifact[]; output: LogOutput } {
  const artifacts = useArtifacts(projectId, { session_id: sessionId, limit: ARTIFACT_LIMIT });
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

/** One thing a session made that opens on its own: an artifact, or a file it handed over. */
export type MadeItem = { key: string; name: string; at?: string } & ({ artifact: Artifact; path?: undefined } | { path: string; artifact?: undefined });

/** What a session made, in the order it made it: a revision never moves an artifact, so "2 of 5" stays the same one. Pure. */
export function madeItems(artifacts: readonly Artifact[], files: readonly string[]): MadeItem[] {
  return [
    ...artifacts
      .toSorted((a, b) => a.created_at.localeCompare(b.created_at))
      .map((artifact) => ({ key: artifact.artifact_id, name: artifact.title, at: artifact.updated_at, artifact })),
    ...files.map((path) => ({ key: path, name: path.split('/').pop() || path, path })),
  ];
}
