import type { ChangeRequest } from '@kortix/sdk';

/**
 * What happened to a change request, from the fields the API serves
 * (`merge_mode`, `auto_merge`, `revert`). The CLI's `crOutcomeLine` reads the
 * same fields, so the cards and `kortix cr show` say the same thing.
 *
 * - `reverted`: merged, then undone by `commitSha` on its base branch.
 * - `merged`: `auto` when auto-merge merged it without a person.
 * - `checking`: open, and an auto-merge run checks it now.
 * - `held`: open, and auto-merge did not merge it; `reason` says why, `code`
 *   names the check, and `retryable` says the next push checks it again.
 */
export type ChangeRequestOutcome =
  | { kind: 'reverted'; commitSha: string }
  | { kind: 'merged'; auto: boolean }
  | { kind: 'checking' }
  | { kind: 'held'; reason: string | null; code: string | null; retryable: boolean }
  | { kind: 'open' }
  | { kind: 'closed' };

export function changeRequestOutcome(cr: ChangeRequest): ChangeRequestOutcome {
  if (cr.status === 'merged') {
    if (cr.revert) return { kind: 'reverted', commitSha: cr.revert.commit_sha };
    return { kind: 'merged', auto: cr.merge_mode === 'auto' || cr.auto_merge?.status === 'merged' };
  }
  if (cr.status === 'closed') return { kind: 'closed' };
  if (cr.auto_merge?.status === 'checking') return { kind: 'checking' };
  if (cr.auto_merge?.status === 'held') {
    const { reason, code, retryable } = cr.auto_merge;
    return { kind: 'held', reason, code, retryable: retryable === true };
  }
  return { kind: 'open' };
}

/**
 * `auto_merge.code` values the author clears by pushing a fix. The same set as
 * the CLI's `AUTHOR_FIXES` (apps/cli/src/commands/cr.ts).
 */
const AUTHOR_FIXES = new Set(['MANIFEST_INVALID', 'MERGE_CONFLICT', 'CR_SECRET_DETECTED']);

/**
 * The `sessionUi.changeRequest` key of the sentence that says what happens to
 * a held request next, as the CLI's `crOutcomeLine` says it:
 *
 * - `heldRetry`: "Not merged yet. It is checked again on the next push."
 * - `heldFix`: "Not merged. Fix it and push: the push checks it again."
 * - `held`: "Waits for a person to review and merge it." (every other hold)
 */
export function heldMessageKey(
  outcome: Extract<ChangeRequestOutcome, { kind: 'held' }>,
): 'heldRetry' | 'heldFix' | 'held' {
  if (outcome.retryable) return 'heldRetry';
  if (outcome.code && AUTHOR_FIXES.has(outcome.code)) return 'heldFix';
  return 'held';
}

/**
 * Whether to offer Revert: a merged request not yet reverted, to a viewer who
 * may merge (`ChangeRequestControls.canMerge`). The revert route asserts the
 * merge's permission, so the gate is the same.
 */
export function canRevertChangeRequest(cr: ChangeRequest, canMerge: boolean): boolean {
  return canMerge && cr.status === 'merged' && !cr.revert;
}

/** The short form of a commit SHA that the cards print. */
export const shortCommitSha = (sha: string) => sha.slice(0, 7);
