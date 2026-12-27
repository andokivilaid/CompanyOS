/**
 * What a refused merge or revert (undo merge) means to a person: one sentence
 * that says what happened, whether anything changed, and one next step.
 *
 * The server answers every refusal with `{ error, code, … }` (contracts C1 and
 * C2 of the review system build). This maps the code, the HTTP status and the
 * body to plain words. It never shows the server's raw text, which can carry
 * git words ("base", "push", "branch") a person cannot act on.
 *
 * Pure: the caller passes the `hardcodedUi.mergeFailure` translator, so the
 * mapping is unit-tested without React.
 */

/** Which write failed. */
export type MergeOp = 'merge' | 'undo';

/** The one next step a failure offers. A surface wires the steps it can do. */
export type MergeFailureAction =
  | 'solve_with_agent'
  | 'fix_with_agent'
  | 'ask_agent'
  | 'reconnect'
  | 'repository_settings'
  | 'try_again'
  | 'dismiss'
  | 'open';

export interface MergeFailure {
  /**
   * `failed`: nothing changed. `pending`: the merge runs or can still land, so
   * the caller reads the change again. `landed`: the work is already in the
   * workspace (the server marks it merged). `stale`: someone else already
   * acted; the list refreshes itself.
   */
  kind: 'failed' | 'pending' | 'landed' | 'stale';
  title: string;
  description?: string;
  action?: MergeFailureAction;
  /** The translated label of `action`. */
  actionLabel?: string;
  /** Paths in conflict, when the server named them. */
  conflicts: string[];
}

/** The `hardcodedUi.mergeFailure` translator, typed loosely: keys come from codes. */
export type MergeFailureTranslator = (key: string, values?: Record<string, string | number>) => string;

interface ReadError {
  code?: string;
  status?: number;
  data: Record<string, unknown>;
}

/** The code, status and body of an `ApiError` (or anything thrown). */
export function readMergeError(error: unknown): ReadError {
  if (!error || typeof error !== 'object') return { data: {} };
  const e = error as { code?: unknown; status?: unknown; data?: unknown; name?: unknown };
  const data = e.data && typeof e.data === 'object' ? (e.data as Record<string, unknown>) : {};
  const bodyCode = typeof data.code === 'string' ? data.code : undefined;
  const ownCode = typeof e.code === 'string' ? e.code : undefined;
  // The SDK fills `code` with the status ("409") when the body has none.
  const code = bodyCode ?? (ownCode && !/^\d+$/.test(ownCode) ? ownCode : undefined);
  const status = typeof e.status === 'number' ? e.status : undefined;
  return { code: code ?? (e.name === 'AbortError' ? 'ABORTED' : undefined), status, data };
}

/**
 * The outcome is open: the request ran out of time, another merge of the same
 * change is running (a second click, another window or person), or the server
 * saved without knowing the result (`CONFIG_SAVE_MAY_HAVE_LANDED`, apps/api).
 */
const STILL_MERGING = new Set([
  'request_deadline',
  'TIMEOUT',
  'CR_HELD_MERGE_BUSY',
  'config_save_queued',
  'config_head_not_recorded',
  'config_save_unreadable',
  'config_save_merged',
  'config_save_unknown',
]);

/** The write may still land: read the change until it settles, never report a failure. */
export function isStillMerging(error: unknown): boolean {
  return STILL_MERGING.has(readMergeError(error).code ?? '');
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

const ACTION_LABEL: Record<MergeFailureAction, string> = {
  solve_with_agent: 'action.solveWithAgent',
  fix_with_agent: 'action.fixWithAgent',
  ask_agent: 'action.askAgent',
  reconnect: 'action.reconnect',
  repository_settings: 'action.repositorySettings',
  try_again: 'action.tryAgain',
  dismiss: 'action.dismiss',
  open: 'action.open',
};

/** Map one refusal to its sentence and next step. */
export function mergeFailure(error: unknown, op: MergeOp, t: MergeFailureTranslator): MergeFailure {
  const { code, status, data } = readMergeError(error);
  const conflicts = strings(data.conflicts);
  const make = (
    kind: MergeFailure['kind'],
    title: string,
    description?: string,
    action?: MergeFailureAction,
  ): MergeFailure => ({
    kind,
    title,
    ...(description ? { description } : {}),
    ...(action ? { action, actionLabel: t(ACTION_LABEL[action]) } : {}),
    conflicts,
  });
  const nothing = t(op === 'undo' ? 'nothingUndone' : 'nothingMerged');

  if (isStillMerging(error)) {
    return make('pending', t(op === 'undo' ? 'stillUndoing' : 'stillMerging'), t('stillHint'));
  }

  switch (code) {
    // ── merge (C1) ─────────────────────────────────────────────────────────
    case 'MERGE_CONFLICT':
      return make('failed', t('conflict', { count: conflicts.length }), nothing, 'solve_with_agent');
    case 'CR_HEAD_MOVED':
      return make('failed', t('headMoved'), nothing, 'open');
    case 'CR_NOTHING_TO_MERGE':
      return make('landed', t('alreadyInWorkspace'));
    case 'CR_NOT_OPEN':
      return make('stale', t(data.status === 'closed' ? 'alreadyDismissed' : 'alreadyMerged'));
    case 'CR_ALREADY_MERGED':
      return make('stale', t('alreadyMerged'));
    case 'CR_HEAD_NOT_PUSHED':
      return make('failed', t('headMoved'), nothing, 'open');
    case 'CR_HEAD_GONE':
    case 'CR_HELD_FILES_GONE':
      return make('failed', t('headGone'), undefined, 'dismiss');
    case 'CR_HELD_BASE_UNAVAILABLE':
      return make('failed', t('outdated'), t('outdatedHint'), 'dismiss');
    case 'CR_SECRET_DETECTED':
      return make('failed', t('secret', { count: count(data.findings_total) }), t('secretHint'), 'ask_agent');
    case 'CR_SECRET_SCAN_INCOMPLETE':
      return make('failed', t('scanIncomplete'), nothing);
    case 'MANIFEST_INVALID':
      return make(
        'failed',
        t('manifest', { count: Array.isArray(data.issues) ? data.issues.length : 0 }),
        nothing,
        'fix_with_agent',
      );
    case 'CR_GOVERNANCE_UNVERIFIED':
      return make('failed', t('governanceUnverified'), nothing, 'try_again');
    case 'repository_disconnected':
      return make('failed', t('disconnected'), nothing, 'reconnect');
    case 'repository_push_rejected':
      return make('failed', t('pushRejected'), nothing, 'repository_settings');
    case 'git_mirror_unavailable':
      return make('failed', t('unavailable'), nothing, 'try_again');
    case 'CR_RISK_NOT_LOW':
      return make('failed', t('riskNotLow'), undefined, 'open');
    case 'CR_SELF_MERGE_REFUSED':
      return make('failed', t('selfMerge'), nothing);
    // ── revert (undo merge) ────────────────────────────────────────────────
    case 'CR_NOT_MERGED':
      return make('stale', t('notMerged'));
    case 'CR_ALREADY_REVERTED':
      return make('stale', t('alreadyUndone'));
    case 'CR_REVERT_CONFLICT':
      return make('failed', t('undoConflict', { count: conflicts.length }), t('nothingUndone'));
    case 'CR_REVERT_CARRIED':
      return make('failed', t('undoNotAttributable'), t('undoNotAttributableHint'));
    case 'CR_REVERT_EMPTY':
      return make('stale', t('undoEmpty'));
    case 'CR_REVERT_NOT_ON_BASE':
    case 'CR_REVERT_UNAVAILABLE':
    case 'CR_REVERT_FAILED':
      return make('failed', t('undoGeneric'), t('nothingUndone'), 'try_again');
    case 'agent_human_only_action':
      return make('failed', t('personOnly'));
    // An access the person lacks on a file or an agent of the change (Drive-style
    // access). The server's sentence names it in plain words; a manager is not the fix here.
    case 'config_level_insufficient':
    case 'removal_needs_manage':
    case 'skill_not_readable':
    case 'agent_not_accessible':
      return make(
        'failed',
        t(op === 'merge' ? 'forbidden' : 'undoForbidden'),
        typeof data.error === 'string' && data.error ? data.error : nothing,
      );
  }

  if (status === 403) {
    return make('failed', t(op === 'merge' ? 'forbidden' : 'undoForbidden'), t('forbiddenHint'));
  }
  if (status === 503) return make('failed', t('busy'), nothing, 'try_again');
  // `CR_MERGE_FAILED` and anything without a code.
  return make('failed', t(op === 'merge' ? 'generic' : 'undoGeneric'), undefined, 'try_again');
}
