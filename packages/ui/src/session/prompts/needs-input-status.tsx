'use client';

import { useTranslations } from '../../i18n';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { StatusBadge } from '../../primitives/status';

/**
 * The status line above a card the run waits on: an agent's question, a
 * permission, a colleague's access. It says the run stopped for the person,
 * so the card reads as a request and not as one more message. The glyph is
 * the session's dot matrix in the warning hue, set beside the badge, not
 * inside it; the badge is a full pill.
 */
/**
 * What the card asks for. A question keeps "Needs your input"; the others
 * name the action, with the same verbs as the scroll-to-latest button.
 */
export type NeedsInputAsk = 'question' | 'permission' | 'approval' | 'access' | 'grant' | 'review';

/** The words for one ask: the verb of its kind, "Needs your input" for a question. */
export function useNeedsInputLabel(ask: NeedsInputAsk): string {
  const t = useTranslations('questionPrompt');
  const tThreads = useTranslations('threads');
  return ask === 'access' || ask === 'grant'
    ? tThreads('scrollToLatestAccess')
    : ask === 'permission' || ask === 'approval'
      ? tThreads('scrollToLatestPermission')
      : ask === 'review'
        ? tThreads('scrollToLatestReview')
        : t('needsInput');
}

export function NeedsInputStatus({ ask = 'question' }: { ask?: NeedsInputAsk } = {}) {
  const label = useNeedsInputLabel(ask);
  return (
    <div role="status" className="relative mb-2 flex items-center gap-1.5">
      <span aria-hidden="true" className="text-kortix-orange inline-flex shrink-0">
        <SessionDotMatrix size={12} />
      </span>
      <StatusBadge tone="warning" className="rounded-full">
        {label}
      </StatusBadge>
    </div>
  );
}

/**
 * The fill of the one primary action on a card the run waits on: the
 * question's Next / Submit, the colleague access Allow, the permission
 * Allow once, a held call's Approve. The brand accent (`kortix-base`), the
 * same on all of them, so stacked cards read as one set. The
 * Button keeps its own press scale. White is the label on the brand blue in
 * both themes; no semantic ink token stays white in dark.
 */
export const NEEDS_INPUT_PRIMARY_BUTTON = 'bg-kortix-base hover:bg-kortix-base text-white hover:opacity-90';
