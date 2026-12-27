/**
 * Why a workspace does not get `config_volume`, or does not lose it, and how
 * every refusal of the switch reads: the steps of the switch refuse with
 * their own errors (the config import, the project folder, the agent split,
 * the reserved Drive names, the Files limits), and a dry run lists them all.
 */
import { filesReservedNameHttpAnswer } from '../../drives/reserved-names';
import { DriveStorageError } from '../../drives/volumes';
import { ManifestImportError, ManifestSyntaxError } from '@kortix/manifest-schema';
import { AgentSplitRefusedError } from '../agent-split';
import { ConfigImportRefusedError } from '../config-source';
import { ConfigFileTooLargeError } from '../config-volume';
import { configImportHttpAnswer } from '../config-volume/import';
import { ProjectFolderImportRefusedError, ProjectFolderVerifyError } from '../config-volume/project-folder-import';
import { oneTreeHttpAnswer } from '../one-tree/errors';
import { RepoSyncError } from '../repo-sync/errors';

export type ConfigSwitchRefusal =
  /** Files of the repository that Files cannot hold. */
  | 'config_switch_files_left_out'
  /** Files in `/Project` that are neither the repository's nor its older copies. */
  | 'config_switch_folder_conflict'
  /** Somebody wrote into `/Project` while the switch copied. */
  | 'config_switch_folder_changed'
  /** A connector or a trigger would not be read from its own file. */
  | 'config_switch_stops_syncing'
  /** An old manifest format that holds errors once converted. */
  | 'config_switch_manifest_invalid'
  /** The conversion of an old manifest format would change the config. */
  | 'config_switch_conversion_differs'
  /** The converted config is not accepted as a version. */
  | 'config_switch_conversion_refused'
  /** Somebody saved the config while the switch converted it. */
  | 'config_switch_config_changed'
  /** The default branch kept moving. */
  | 'config_switch_git_moving'
  /** Changes made while the flag was on that the repository does not have. */
  | 'config_off_not_in_git';

/** The batch script that switches a workspace of any size, as an operator runs it from `apps/api`. */
export const CONFIG_SWITCH_SCRIPT = 'src/scripts/config-volume-import.ts --switch';

/** Paths an answer names at most; `total` says how many there are. */
const ANSWER_PATHS = 200;

export class ConfigSwitchRefusedError extends Error {
  readonly status = 409 as const;
  readonly detail: { paths?: string[]; total?: number; script?: string; reasons?: Record<string, number> };
  constructor(
    readonly code: ConfigSwitchRefusal,
    message: string,
    detail: { paths?: readonly string[]; script?: string; reasons?: Record<string, number> } = {},
  ) {
    super(message);
    this.name = 'ConfigSwitchRefusedError';
    const { paths, ...rest } = detail;
    this.detail = { ...rest, ...(paths ? { paths: [...paths].sort().slice(0, ANSWER_PATHS), total: paths.length } : {}) };
  }
}

/** One refusal as a report and an HTTP answer hold it. */
export interface SwitchRefusal {
  code: string;
  status: number;
  message: string;
  detail: Record<string, unknown>;
}

/** {@link SwitchRefusal} of an error any step of the switch refuses with; null for a failure that is no refusal. */
export function switchRefusalOf(err: unknown): SwitchRefusal | null {
  if (
    err instanceof ConfigSwitchRefusedError ||
    err instanceof ConfigImportRefusedError ||
    err instanceof ProjectFolderImportRefusedError ||
    err instanceof AgentSplitRefusedError
  ) {
    return { code: err.code, status: err.status, message: err.message, detail: { ...err.detail } };
  }
  if (err instanceof ConfigFileTooLargeError) return { code: 'config_import_file_too_large', status: 413, message: err.message, detail: { paths: err.paths, limit_bytes: err.limitBytes } };
  if (err instanceof RepoSyncError && err.code === 'too_many_files') return { code: 'project_folder_import_too_large', status: 413, message: err.message, detail: {} };
  // The Files limits of the plan: a write that does not fit.
  if (err instanceof DriveStorageError && (err.code === 'storage_limit_exceeded' || err.code === 'file_too_large')) return { code: err.code, status: err.status, message: err.message, detail: {} };
  if (err instanceof ManifestImportError || err instanceof ManifestSyntaxError) return { code: 'agent_split_manifest_invalid', status: 409, message: `The manifest does not read: ${err.message}`, detail: {} };
  const known = filesReservedNameHttpAnswer(err) ?? oneTreeHttpAnswer(err);
  if (!known) return null;
  const { error, code, ...detail } = known.body;
  return { code: String(code), status: known.status, message: String(error), detail };
}

type HttpStatus = 400 | 403 | 404 | 409 | 413 | 422 | 500 | 502 | 503;

/** The answer of the two `features` routes for whatever a flag write threw on its way; null for an error no step of the switch knows. */
export function configSwitchHttpAnswer(err: unknown, projectId: string): { status: HttpStatus; body: Record<string, unknown> } | null {
  const refusal = switchRefusalOf(err);
  if (refusal) return { status: refusal.status as HttpStatus, body: { error: refusal.message, code: refusal.code, ...refusal.detail } };
  if (err instanceof ProjectFolderVerifyError) return { status: 500, body: { error: err.message, code: 'project_folder_verify_failed', paths: err.paths.slice(0, ANSWER_PATHS) } };
  return configImportHttpAnswer(err, projectId);
}
