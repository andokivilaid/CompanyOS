'use client';

/**
 * What a person reads before they accept a held config change (a suggestion,
 * Drive-style Access Plan A6.3): who wrote it, why it waits, and what accepting
 * it needs (the level on each Files path it changes, F11). Review's change
 * detail and Settings › Versions show it above the diff.
 */

import { heldConfigChangeOf, type ChangeRequest, type HeldConfigChange } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { useChangeRequest } from '../hooks/use-change-requests';


/** Each level a suggestion's accept needs, with the paths that need it: `[['manage', ['/Config/agents/a.yaml']]]`. */
export function suggestionNeeds(held: Pick<HeldConfigChange, 'requires'> | null): Array<['write' | 'manage', string[]]> {
  const paths = held?.requires?.paths ?? [];
  return (['manage', 'write'] as const)
    .map((need) => [need, paths.filter((p) => p.need === need).map((p) => p.tree)] as ['write' | 'manage', string[]])
    .filter(([, trees]) => trees.length > 0);
}

/** Who wrote the suggestion and why it waits, then one line per level its accept needs. */
export function SuggestionFactsLines({ changeRequest }: { changeRequest: ChangeRequest }) {
  const t = useTranslations('configVersions');
  const held = heldConfigChangeOf(changeRequest);
  if (!held) return null;
  const reason = held.detail || (held.reason === 'automerge' ? t('heldAutomerge') : held.reason);
  // A person's suggestion names its author; an agent's held change reads as before: "<agent> · <reason>".
  const author = held.author.label ? (held.from === 'person' ? t('suggestionBy', { author: held.author.label }) : held.author.label) : '';
  return (
    <span className="flex flex-col gap-0.5" data-testid="suggestion-facts">
      <span className="text-muted-foreground text-xs text-pretty">
        {[author, reason].filter(Boolean).join(' · ')}
      </span>
      {suggestionNeeds(held).map(([need, trees]) => (
        <span key={need} className="text-muted-foreground text-xs text-pretty">
          {t('suggestionNeeds', { level: need, paths: trees.join(', ') })}
        </span>
      ))}
    </span>
  );
}

/** {@link SuggestionFactsLines} of change request `crId`, read with the detail's own query. */
export function SuggestionFacts({ crId }: { crId: string }) {
  const { data } = useChangeRequest(crId);
  return data?.change_request ? <SuggestionFactsLines changeRequest={data.change_request} /> : null;
}
