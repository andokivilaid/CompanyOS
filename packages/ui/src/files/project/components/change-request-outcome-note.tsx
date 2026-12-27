'use client';

import type { ChangeRequest } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { Alert, AlertDescription, AlertTitle } from '../../../primitives/alert';
import { changeRequestOutcome, heldMessageKey, shortCommitSha } from '../../../internal/lib/change-request-outcome';

/**
 * The one line auto-merge and revert add to a change request's detail:
 *
 * - held by auto-merge: a warning that says what happens next, in the CLI's
 *   words (`heldMessageKey`), with the hold's reason under it;
 * - reverted: the commit that undid the merge.
 *
 * Every other state renders nothing: the status badge already says it.
 */
export function ChangeRequestOutcomeNote({ cr }: { cr: ChangeRequest }) {
  const t = useTranslations('sessionUi.changeRequest');
  const outcome = changeRequestOutcome(cr);
  if (outcome.kind === 'held') {
    return (
      <Alert variant="warning">
        <AlertTitle>{t(heldMessageKey(outcome))}</AlertTitle>
        {outcome.reason ? <AlertDescription>{outcome.reason}</AlertDescription> : null}
      </Alert>
    );
  }
  if (outcome.kind === 'reverted') {
    return <p className="text-muted-foreground text-sm">{t('revertedIn', { sha: shortCommitSha(outcome.commitSha) })}</p>;
  }
  return null;
}
