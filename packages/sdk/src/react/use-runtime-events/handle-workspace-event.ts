import type { QueryClient } from '@tanstack/react-query';
import { useSyncStore } from '../../browser/stores/sync-store';
import { infoToast } from '../../platform/ui';
import { binaryBlobKeys, fileContentKeys, fileListKeys, gitStatusKeys } from '../file-keys';
import { qk } from '../query-keys';
import { ptyKeys } from '../use-runtime-pty';
import { runtimeKeys } from '../use-runtime-sessions';
import type { HandlerContext } from './handler-context';
import { scheduleProjectMetadataRefetch } from './helpers';
import type { RuntimeEvent } from './types';

const FILE_EDIT_COALESCE_MS = 300;

interface FileEditCoalescer {
  timer: ReturnType<typeof setTimeout> | null;
  hasPending: boolean;
  paths: Set<string>;
  projects: Set<string>;
}

const fileEditCoalescers = new WeakMap<QueryClient, FileEditCoalescer>();

function invalidateProjectArtifacts(queryClient: QueryClient, projects: Iterable<string>): void {
  for (const projectId of projects) {
    const prefix = qk.project.artifacts(projectId);
    // Historical commits are immutable; a live edit changes current reads only.
    queryClient.invalidateQueries({
      queryKey: prefix,
      refetchType: 'active',
      predicate: (query) =>
        prefix.every((part, index) => query.queryKey[index] === part) &&
        (query.queryKey[prefix.length] === 'list' ||
          (query.queryKey[prefix.length] === 'one' && query.queryKey.at(-1) === 'current')),
    });
    queryClient.invalidateQueries({
      queryKey: [...qk.project.scope(projectId), 'artifact-text'],
      refetchType: 'active',
    });
  }
}

function invalidateFileEdits(
  queryClient: QueryClient,
  projects: Iterable<string>,
  paths: ReadonlySet<string>,
): void {
  invalidateProjectArtifacts(queryClient, projects);
  queryClient.invalidateQueries({ queryKey: fileListKeys.all, type: 'active' });
  queryClient.invalidateQueries({ queryKey: gitStatusKeys.all, type: 'active' });
  queryClient.invalidateQueries({ queryKey: runtimeKeys.vcsDiffAll(), type: 'active' });
  if (paths.size > 0) {
    const matchesEditedFiles = (query: { queryKey: readonly unknown[] }) => {
      const raw = query.queryKey[3];
      if (typeof raw !== 'string') return true;
      const qPath = raw.replace(/^\/+/, '');
      for (const edited of paths) {
        if (qPath === edited || qPath.endsWith(`/${edited}`) || edited.endsWith(`/${qPath}`)) {
          return true;
        }
      }
      return false;
    };
    queryClient.invalidateQueries({
      queryKey: fileContentKeys.all,
      type: 'active',
      predicate: matchesEditedFiles,
    });
    queryClient.invalidateQueries({
      queryKey: binaryBlobKeys.all,
      type: 'active',
      predicate: matchesEditedFiles,
    });
  }
}

/** Cancel any trailing coalesced `file.edited` flush (e.g. turn end invalidates workspace files, while flushing pending artifact invalidations). Internal. */
export function cancelPendingFileEdits(queryClient: QueryClient): void {
  const coalescer = fileEditCoalescers.get(queryClient);
  if (!coalescer) return;
  if (coalescer.timer !== null) {
    clearTimeout(coalescer.timer);
    coalescer.timer = null;
  }
  const pendingProjects = Array.from(coalescer.projects);
  coalescer.hasPending = false;
  coalescer.paths.clear();
  coalescer.projects.clear();
  if (pendingProjects.length > 0) {
    invalidateProjectArtifacts(queryClient, pendingProjects);
  }
}

function scheduleFileEditInvalidation(
  queryClient: QueryClient,
  projectId: string | null,
  filePath: string | undefined,
): void {
  let coalescer = fileEditCoalescers.get(queryClient);
  if (!coalescer) {
    coalescer = { timer: null, hasPending: false, paths: new Set(), projects: new Set() };
    fileEditCoalescers.set(queryClient, coalescer);
  }
  const normalizedPath = filePath ? filePath.replace(/^\/+/, '') : undefined;
  if (coalescer.timer === null) {
    // Leading edge: flush immediately so single edits react without latency,
    // then coalesce any burst within the next 300ms into one trailing flush.
    const leadingPaths = new Set<string>();
    if (normalizedPath) leadingPaths.add(normalizedPath);
    const leadingProjects = projectId ? [projectId] : [];
    invalidateFileEdits(queryClient, leadingProjects, leadingPaths);
    const state = coalescer;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.hasPending) return;
      const paths = new Set(state.paths);
      const projects = Array.from(state.projects);
      state.hasPending = false;
      state.paths.clear();
      state.projects.clear();
      invalidateFileEdits(queryClient, projects, paths);
    }, FILE_EDIT_COALESCE_MS);
    return;
  }
  coalescer.hasPending = true;
  if (projectId) coalescer.projects.add(projectId);
  if (normalizedPath) coalescer.paths.add(normalizedPath);
}
export function handleWorkspaceEvent(event: RuntimeEvent, ctx: HandlerContext) {
  const { queryClient, markSessionAbortedLocally, fetchLspDiagnosticsDebounced } = ctx;
  switch (event.type) {
    case 'session.diff': {
      const props = event.properties;
      if (props.sessionID) {
        queryClient.setQueryData([...runtimeKeys.all, 'session-diff', props.sessionID], props.diff);
      }
      queryClient.invalidateQueries({ queryKey: runtimeKeys.vcsDiffAll(), type: 'active' });
      break;
    }
    case 'todo.updated': {
      const props = event.properties;
      if (props.sessionID) {
        queryClient.setQueryData(runtimeKeys.sessionTodo(props.sessionID), props.todos);
      }
      break;
    }
    case 'vcs.branch.updated': {
      const props = event.properties;
      queryClient.setQueryData([...runtimeKeys.all, 'vcs'], { branch: props.branch });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.vcsDiffAll(), type: 'active' });
      break;
    }
    case 'server.instance.disposed': {
      for (const [sessionID, status] of Object.entries(useSyncStore.getState().sessionStatus)) {
        if (status?.type !== 'idle') {
          markSessionAbortedLocally.current(
            sessionID,
            'The operation was aborted because the server instance was disposed.',
          );
        }
      }
      queryClient.invalidateQueries({ queryKey: runtimeKeys.sessions(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.mcpStatus(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.skills(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.agents(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.toolIds(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.commands(), type: 'active' });
      break;
    }
    case 'lsp.updated': {
      queryClient.invalidateQueries({
        queryKey: [...runtimeKeys.all, 'lsp'],
        type: 'active',
      });
      fetchLspDiagnosticsDebounced.current();
      break;
    }
    case 'lsp.client.diagnostics': {
      fetchLspDiagnosticsDebounced.current();
      break;
    }
    case 'mcp.tools.changed': {
      queryClient.refetchQueries({ queryKey: runtimeKeys.mcpStatus(), type: 'active' });
      queryClient.refetchQueries({ queryKey: runtimeKeys.toolIds(), type: 'active' });
      break;
    }
    case 'pty.created':
    case 'pty.updated':
    case 'pty.exited':
    case 'pty.deleted': {
      queryClient.invalidateQueries({ queryKey: ptyKeys.listPrefix(), type: 'active' });
      break;
    }
    case 'worktree.ready': {
      queryClient.invalidateQueries({ queryKey: runtimeKeys.worktrees(), type: 'active' });
      queryClient.invalidateQueries({ queryKey: runtimeKeys.projects(), type: 'active' });
      break;
    }
    case 'worktree.failed': {
      queryClient.invalidateQueries({ queryKey: runtimeKeys.worktrees(), type: 'active' });
      break;
    }
    case 'project.updated': {
      scheduleProjectMetadataRefetch(queryClient);
      break;
    }
    case 'file.edited': {
      scheduleFileEditInvalidation(queryClient, ctx.projectId, event.properties.file);
      break;
    }
    case 'installation.updated': {
      const installProps = event.properties;
      const versionStr = installProps.version ? ` (v${installProps.version})` : '';
      infoToast(`Installation updated${versionStr}. Restart to apply changes.`, {
        duration: 10_000,
      });
      break;
    }
    case 'installation.update-available': {
      const updateProps = event.properties;
      const versionLabel = updateProps.version ? `v${updateProps.version}` : 'A new version';
      infoToast(`${versionLabel} is available. Update when you're ready.`, {
        duration: 15_000,
      });
      break;
    }
    default:
      break;
  }
}
