import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { groupSteps, parseArtifactUrl, type SessionLogMessage, type ToolCallBlock } from '@kortix/sdk';
import { useArtifacts, useSessionLogOlder, useSessionLogThread } from '@kortix/sdk/react';
import { useKortixComputerStore } from '../../../internal/stores/kortix-computer-store';
import { artifactKindOf } from '../../../primitives/kind-glyphs';
import { samePartsList } from '../../turn/same-parts';
import { deriveIsRunning } from '../easy/easy-panel-logic';
import { chatOlderLoader } from '../../thread/older-history-registry';
import { collectAllToolCalls } from './collect-tool-parts';
import { deriveContext, deriveTurnSources, deriveOutputs, type OutputItem } from './derive-panels';
import { latestRunMessages } from './latest-run';
import { sortOutputs } from './output-priority';
import { deriveRunOutcome, type RunOutcome } from './run-outcome';

/** The previous list while its elements are unchanged, so memos keyed on it hold across a text delta. */
function useSameList<T>(next: T[]): T[] {
  const ref = useRef(next);
  const list = samePartsList(ref.current, next) ? ref.current : next;
  useLayoutEffect(() => {
    ref.current = list;
  });
  return list;
}

/** Pages the panel reads past the first one when open: 3 × 100 messages. Avoids flooding the unvirtualized chat DOM. */
const PANEL_HISTORY_PAGE_CAP = 3;

/**
 * The panel describes the whole session, not the chat's loaded window. Only pulls older pages
 * when the panel (detail or action cards) is actually open, so a collapsed panel never silently
 * crawls hundreds of messages into the live unvirtualized transcript DOM.
 */
function useFullPanelHistory(projectId: string | undefined, projectSessionId: string | undefined, panelOpen: boolean) {
  const enabled = panelOpen && !!projectId && !!projectSessionId;
  const { hasOlder } = useSessionLogOlder(
    { projectId: projectId ?? '', sessionId: projectSessionId ?? '' },
    undefined,
    { enabled },
  );
  const [pulled, setPulled] = useState({ key: '', count: 0 });
  const key = `${projectId ?? ''}/${projectSessionId ?? ''}`;
  const count = pulled.key === key ? pulled.count : 0;
  useEffect(() => {
    if (!enabled || !hasOlder || count >= PANEL_HISTORY_PAGE_CAP) return;
    let cancelled = false;
    const run = () => {
      const load = chatOlderLoader(projectSessionId!);
      if (!load) return;
      void load().finally(() => {
        if (!cancelled) setPulled({ key, count: count + 1 });
      });
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      const id = window.requestIdleCallback(run, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }
    const id = setTimeout(run, 200);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [enabled, hasOlder, count, key, projectSessionId]);
}

/** True when `next` differs from `prev` only in non-tool blocks of the trailing message (pure text streaming delta). */
function sameToolBlocks(
  prev: readonly SessionLogMessage[] | undefined,
  next: readonly SessionLogMessage[] | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  const n = next.length;
  if (n === 0) return true;
  for (let i = 0; i < n - 1; i++) {
    if (prev[i] !== next[i]) return false;
  }
  const prevLast = prev[n - 1];
  const nextLast = next[n - 1];
  if (prevLast === nextLast) return true;
  if (prevLast.message_id !== nextLast.message_id || prevLast.role !== nextLast.role) return false;
  const prevBlocks = prevLast.blocks;
  const nextBlocks = nextLast.blocks;
  let pi = 0;
  let ni = 0;
  while (true) {
    while (pi < prevBlocks.length && prevBlocks[pi].type !== 'tool_call') pi++;
    while (ni < nextBlocks.length && nextBlocks[ni].type !== 'tool_call') ni++;
    if (pi >= prevBlocks.length && ni >= nextBlocks.length) return true;
    if (pi >= prevBlocks.length || ni >= nextBlocks.length) return false;
    if (prevBlocks[pi] !== nextBlocks[ni]) return false;
    pi++;
    ni++;
  }
}

export function usePanelDerivations({ sessionId, projectId, projectSessionId, isSessionBusy }: {
  sessionId: string;
  projectId?: string;
  projectSessionId?: string;
  isSessionBusy: boolean;
}) {
  const panelOpen = useKortixComputerStore((s) => s.isSidePanelOpen || s.isActionPanelOpen);
  // The root thread's messages: the `fromV1` live view of the v1 rows while
  // v2 is off, the API's session log on v2. Tool calls and message info only:
  // a streamed text delta replaces its message, never the message's tool-call
  // blocks, so the fast-path gate below skips re-scanning all messages every 250ms.
  const thread = useSessionLogThread(
    {
      projectId: projectId ?? '',
      sessionId: projectSessionId ?? '',
      runtimeSessionId: sessionId,
    },
    undefined,
    { throttleMs: 250 },
  );
  const messages = thread?.messages;
  useFullPanelHistory(projectId, projectSessionId, panelOpen);

  const toolCacheRef = useRef<{
    messages: readonly SessionLogMessage[] | undefined;
    calls: ToolCallBlock[];
    latestCalls: ToolCallBlock[];
  } | null>(null);
  const derivedTools = useMemo(() => {
    const cached = toolCacheRef.current;
    if (cached && sameToolBlocks(cached.messages, messages)) {
      return cached;
    }
    return {
      messages,
      calls: collectAllToolCalls(messages),
      latestCalls: collectAllToolCalls(latestRunMessages(messages)),
    };
  }, [messages]);
  useLayoutEffect(() => {
    toolCacheRef.current = derivedTools;
  });

  const calls = useSameList(derivedTools.calls);
  const steps = useMemo(() => groupSteps(calls), [calls]);
  const latestCalls = useSameList(derivedTools.latestCalls);
  const latestIds = useMemo(() => new Set(latestCalls.map((c) => c.call_id)), [latestCalls]);
  const outputs = useMemo(() => deriveOutputs(calls, { latestRun: latestIds }), [calls, latestIds]);
  const context = useMemo(() => deriveContext(calls), [calls]);
  const sources = useMemo(() => deriveTurnSources(calls), [calls]);

  // The latest run's own steps, not the session's — read by `outcome` below (a
  // text-only turn must never inherit a verdict from an old errored run
  // further back in the session).
  const latestSteps = useMemo(() => groupSteps(latestCalls), [latestCalls]);

  // A running app is not "one of" the outputs — it's the thing the user asked
  // for, and a list flattens it into row 13 of 13 under a dozen .tsx files they
  // never wanted. It gets its own card; Outputs keeps the files.
  const apps = useMemo(() => outputs.filter((o) => o.kind === 'app'), [outputs]);
  // Sorted, not filtered: everything the agent produced is still here, but the
  // report leads and the twelve files it took to build the report follow. See
  // `sortOutputs` — chronological order buries the answer under its scaffolding.
  //
  // Fresh-first inside the human ranking: the latest run's deliverables lead,
  // then everything the session has ever produced, each group in sortOutputs
  // order. A returning user sees what's new without losing what's old.
  // The artifacts this session published (Docs, sheets, slides, pages, PDFs) are what the
  // person asked for: they lead the list by kind and title, newest change first. The agent
  // often publishes with the CLI, so no tool call names them; the list is read by session.
  const made = useArtifacts(projectId && projectSessionId ? projectId : null, { session_id: projectSessionId });
  const artifacts = useMemo<OutputItem[]>(
    () =>
      (made.data ?? []).map((a) => ({
        kind: 'artifact',
        callID: `artifact:${a.artifact_id}`,
        name: a.title,
        url: `/workspaces/${a.project_id}/artifacts/${a.artifact_id}`,
        artifactKind: artifactKindOf(a),
        shown: true,
      })),
    [made.data],
  );
  const files = useMemo(() => {
    // A `show`n link to one of them is the same artifact: one row, which keeps its New/Updated badge.
    const freshById = new Map<string, OutputItem['fresh']>();
    const nonApps = outputs.filter((o) => {
      if (o.kind === 'app') return false;
      const ref = o.kind === 'artifact' ? parseArtifactUrl(o.url) : null;
      const id = ref ? `artifact:${ref.artifactId}` : null;
      if (!id || !artifacts.some((a) => a.callID === id)) return true;
      if (o.fresh && freshById.get(id) !== 'updated') freshById.set(id, o.fresh);
      return false;
    });
    return [
      ...artifacts.map((a) => (freshById.has(a.callID) ? { ...a, fresh: freshById.get(a.callID) } : a)),
      ...sortOutputs(nonApps.filter((o) => o.fresh)),
      ...sortOutputs(nonApps.filter((o) => !o.fresh)),
    ];
  }, [outputs, artifacts]);

  // Part-derived alone flickers between tool calls (assistant text streams
  // with no part running/pending) — OR it with the session's own status so
  // Outputs only auto-expands at the real finish. See `deriveIsRunning`.
  const isRunning = deriveIsRunning(
    steps.some((s) => s.status === 'running'),
    isSessionBusy,
  );

  const lastStepStatus = latestSteps[latestSteps.length - 1]?.status;
  const outcomeCacheRef = useRef<{
    lastMessageId: string | undefined;
    lastStatus: string | undefined;
    lastError: unknown;
    lastStepStatus: typeof lastStepStatus;
    outcome: RunOutcome;
  } | null>(null);
  const outcomeEntry = useMemo(() => {
    const last = messages && messages.length > 0 ? messages[messages.length - 1] : undefined;
    const cached = outcomeCacheRef.current;
    if (
      cached &&
      last &&
      (last.role === 'assistant' || last.kind === 'compaction') &&
      cached.lastMessageId === last.message_id &&
      cached.lastStatus === last.status &&
      cached.lastError === last.error &&
      cached.lastStepStatus === lastStepStatus
    ) {
      return cached;
    }
    return {
      lastMessageId: last?.message_id,
      lastStatus: last?.status,
      lastError: last?.error,
      lastStepStatus,
      outcome: deriveRunOutcome(messages, lastStepStatus),
    };
  }, [messages, lastStepStatus]);
  useLayoutEffect(() => {
    outcomeCacheRef.current = outcomeEntry;
  });
  const outcome = outcomeEntry.outcome;

  return { steps, calls, outputs, context, sources, apps, files, isRunning, outcome };
}
