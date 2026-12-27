'use client';

import { LockSimpleIcon, UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';

import { agentDisplayName } from '../../../internal/components/agent-mark';
import { Badge } from '../../../primitives/badge';
import Hint from '../../../primitives/hint';
import { useTranslations } from '../../../i18n';

import type { AccountVisibility } from './connector-connections';

/**
 * Who may use a connector account or a secret value, as one small badge: only
 * you, everyone in the project, or the first names. The hint lists everyone.
 */
export function AudienceBadge({
  visibility,
  labels,
}: {
  visibility: AccountVisibility;
  /** Every audience label, for the hint. */
  labels: readonly string[];
}) {
  const tSharing = useTranslations('accessSharing');
  return (
    <Hint
      label={
        visibility.kind === 'named'
          ? tSharing('sharedWith', { names: labels.join(', ') })
          : visibility.kind === 'everyone'
            ? tSharing('everyoneMeta')
            : tSharing('onlyYouDescription')
      }
    >
      <Badge variant="secondary" size="sm" data-testid="account-visibility">
        {visibility.kind === 'you'
          ? tSharing('onlyYou')
          : visibility.kind === 'everyone'
            ? tSharing('visibilityEveryone')
            : visibility.more > 0
              ? tSharing('visibilityNamedMore', { names: visibility.names.join(', '), count: visibility.more })
              : visibility.names.join(', ')}
      </Badge>
    </Hint>
  );
}

/**
 * The same audience as {@link AudienceBadge}, as plain meta text for a row's
 * second line. `data-testid` matches the badge so tests read either.
 */
export function AudienceText({
  visibility,
  labels,
}: {
  visibility: AccountVisibility;
  labels: readonly string[];
}) {
  const tSharing = useTranslations('accessSharing');
  const text =
    visibility.kind === 'you'
      ? tSharing('onlyYou')
      : visibility.kind === 'everyone'
        ? tSharing('visibilityEveryone')
        : visibility.more > 0
          ? tSharing('visibilityNamedMore', { names: visibility.names.join(', '), count: visibility.more })
          : visibility.names.join(', ');
  if (visibility.kind !== 'named') return <span data-testid="account-visibility">{text}</span>;
  return (
    <Hint label={tSharing('sharedWith', { names: labels.join(', ') })}>
      <span data-testid="account-visibility">
        {text}
      </span>
    </Hint>
  );
}

/**
 * Who may use an account, as a row column: the glyph and the same words as
 * {@link AudienceText}. Every account row shows it here (an agent's
 * Connectors, a connector's Accounts and Agents), so it reads alike everywhere.
 */
export function AccountAudience({ visibility, labels }: { visibility: AccountVisibility; labels: readonly string[] }) {
  const Icon = visibility.kind === 'you' ? LockSimpleIcon : visibility.kind === 'everyone' ? UsersThreeIcon : UsersIcon;
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">
        <AudienceText visibility={visibility} labels={labels} />
      </span>
    </span>
  );
}

/** An account's sharing with agents named as the product names them ("Worker"), not by their id. */
export function withAgentDisplayNames<C extends { shared_with?: Array<{ principal_type: string; label: string }> }>(connection: C): C {
  if (!connection.shared_with?.some((share) => share.principal_type === 'agent')) return connection;
  return {
    ...connection,
    shared_with: connection.shared_with.map((share) => (share.principal_type === 'agent' ? { ...share, label: agentDisplayName(share.label) } : share)),
  };
}
