/**
 * Where things live inside a session sandbox, for the parts that agree on it:
 * kortixd (which bundles this file), the image layers `@kortix/shared` writes,
 * and the `kortix` CLI. No imports: kortixd is a standalone binary.
 */

/** tmpfs directory kortixd writes the agent env file into. */
export const AGENT_ENV_DIR = '/dev/shm/kortix';
/** The agent env file. The image's shell profile sources it. */
export const AGENT_ENV_FILE = `${AGENT_ENV_DIR}/agent-env.sh`;

/** Managed-skill overlay root the image bakes and kortixd refreshes. */
export const MANAGED_SKILLS_DIR = '/opt/kortix/managed-skills';
/** The runtime-asset bookkeeping the image bakes beside the overlay. */
export const RUNTIME_ASSETS_STATE_PATH = '/opt/kortix/runtime-assets-state.json';

/**
 * The workspace view: one read-only tree of the session's config release and
 * its Files folders, laid out like the workspace repository. kortixd mounts it
 * (services/workspace-view); the workspace cache builder runs from it.
 */
export const WORKSPACE_VIEW_DIR = '/opt/kortix/workspace';

/**
 * The session's folders, for the workspace view. apps/api writes it beside
 * `/drives/README.md` whenever the drive notes change (drives/service.ts
 * `refreshDriveNotes`); kortixd reads it.
 */
export const DRIVE_MOUNTS_FILE = '/drives/.kortix-mounts.json';

/** One folder a session mounts, in {@link DRIVE_MOUNTS_FILE}. */
export interface DriveMountsFileEntry {
  mount_path: string;
  /** The folder of the workspace's Files the mount is: `/Project`, `/Project/Memory`, a person's own folder. */
  folder: string;
  read_only: boolean;
}

/** {@link DRIVE_MOUNTS_FILE}. */
export interface DriveMountsFileBody {
  version: 1;
  mounts: DriveMountsFileEntry[];
  /** The config names (repository-relative) a `/Project` file never shows at in the view: config comes from the release. */
  hide: string[];
}

/**
 * The files (and source directories) outside `apps/kortix-sandbox-agent-server`
 * that kortixd bundles into its binary, repo-relative. apps/api fingerprints them with the daemon
 * source, so a change to one rebuilds sandbox images, and the Dockerfiles copy
 * them. A kortixd test fails when the daemon imports a file not listed here.
 */
export const KORTIXD_SHARED_SOURCES = [
  // The voice runtime (`@kortix/voice/kortix`), loaded with a dynamic import: one directory.
  'packages/voice/src',
  'packages/shared/src/peer-message-prompt.ts',
  'packages/shared/src/ssrf-guard.ts',
  'packages/shared/src/workspace-tree.ts',
  'packages/shared/src/workspace-tree-client.ts',
  'packages/shared/src/workspace-tree-fs.ts',
  'packages/shared/src/utils/string.ts',
  'packages/api-contract/src/browser-intent.ts',
  'packages/api-contract/src/claude-agent.ts',
  'packages/api-contract/src/compiled-agent-config-env.ts',
  'packages/api-contract/src/computer-link.ts',
  'packages/api-contract/src/egress-shim-rules.ts',
  'packages/api-contract/src/fallback-models.ts',
  'packages/api-contract/src/kortix-tool-card.ts',
  'packages/api-contract/src/multi-agent.ts',
  'packages/api-contract/src/permission-rules.ts',
  'packages/api-contract/src/runtime-relay.ts',
  'packages/api-contract/src/sandbox-layout.ts',
  'packages/api-contract/src/secret-env-value.ts',
  'packages/api-contract/src/secret-relay.ts',
  'packages/api-contract/src/session-log/capabilities.ts',
  'packages/api-contract/src/session-log/events.ts',
  'packages/api-contract/src/session-log/index.ts',
  'packages/api-contract/src/session-log/live.ts',
  'packages/api-contract/src/session-log/model-view.ts',
  'packages/api-contract/src/session-log/schema.ts',
  'packages/api-contract/src/session-log/types.ts',
  'packages/api-contract/src/session-log/v1.ts',
  'packages/api-contract/src/session-log/wire.ts',
  'packages/api-contract/src/terminal.ts',
  'packages/api-contract/src/transcript.ts',
  'packages/api-contract/src/websocket-auth.ts',
  'packages/api-contract/src/wire-values.ts',
  'packages/sdk/src/core/wire-values.ts',
  'packages/sdk/src/core/session/wire-message-id.ts',
] as const;
