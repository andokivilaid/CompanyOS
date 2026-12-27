/** Why a workspace does not get `config_one_tree`, or does not lose it: nothing was changed. */

export type OneTreeRefusal =
  /** `config_volume` holds no version, or `path_access` has no stored general access yet. */
  | 'one_tree_not_ready'
  /** The repository's other files were never copied into `/Project`. */
  | 'one_tree_project_folder_missing'
  /** Two different files claim one repository path. */
  | 'one_tree_path_collision'
  /** Files the config volume cannot hold. */
  | 'one_tree_files_left_out'
  /** The whole tree is over what a version may hold. */
  | 'one_tree_too_large'
  /** The access of a person or an agent cannot stay as it is. */
  | 'one_tree_access_changes'
  /** More files than the request may move: the operator script does it. */
  | 'one_tree_use_script'
  /** GitHub sync holds the workspace. */
  | 'one_tree_sync_busy'
  /** Another switch of the workspace runs, or one that stopped waits for its clean-up. */
  | 'one_tree_running'
  /** The workspace has one tree already. */
  | 'one_tree_already_on'
  /** Somebody kept changing the files. */
  | 'one_tree_files_moving'
  /** Files is full: memory could not be copied. */
  | 'one_tree_storage_full'
  /** The flag cannot go off again. */
  | 'one_tree_off_refused';

/** What one request may move: the operator script moves more. The limits of the config import's route. */
export const ONE_TREE_ROUTE_LIMITS = { files: 500, bytes: 25 * 1024 * 1024 } as const;

/** Paths an answer names at most; `count` says how many there are. */
export const ANSWER_PATHS = 200;

export interface OneTreeRefusalDetail {
  paths?: string[];
  count?: number;
  /** How many paths per reason. */
  reasons?: Record<string, number>;
  limits?: { files: number; bytes: number };
  script?: string;
}

export class OneTreeRefusedError extends Error {
  readonly status: 409 | 413;
  readonly detail: OneTreeRefusalDetail;
  constructor(
    readonly code: OneTreeRefusal,
    message: string,
    detail: OneTreeRefusalDetail = {},
  ) {
    super(message);
    this.name = 'OneTreeRefusedError';
    this.status = code === 'one_tree_use_script' ? 413 : 409;
    this.detail = detail.paths ? { ...detail, count: detail.count ?? detail.paths.length, paths: detail.paths.slice(0, ANSWER_PATHS) } : detail;
  }
}

/** The answer of the two `features` routes; null for any other error. */
export function oneTreeHttpAnswer(err: unknown): { status: 409 | 413; body: Record<string, unknown> } | null {
  return err instanceof OneTreeRefusedError ? { status: err.status, body: { error: err.message, code: err.code, ...err.detail } } : null;
}
