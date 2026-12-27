'use client';

import { Badge } from '../../primitives/badge';
import { cn } from '../../internal/lib/utils';
import type { ProjectSession } from '@kortix/sdk';

import { formatSessionLabel, visibleSessionLabels } from '../sidebar/modal/session-labels';

/** A session's human-visible labels as outline badges: the first `max`, then `+N` with the rest in its title. */
export function SessionLabelBadges({
  session,
  max = 3,
  className,
}: {
  session: Pick<ProjectSession, 'labels'>;
  max?: number;
  className?: string;
}) {
  const labels = visibleSessionLabels(session.labels);
  if (labels.length === 0) return null;
  const shown = labels.slice(0, max);
  const rest = labels.slice(max);
  return (
    <span className={cn('flex min-w-0 shrink items-center gap-1', className)} data-session-labels="true">
      {shown.map((label) => {
        const display = formatSessionLabel(label);
        return (
          <Badge key={label} variant="outline" className="max-w-32" title={display}>
            <span className="truncate">{display}</span>
          </Badge>
        );
      })}
      {rest.length > 0 ? (
        <Badge variant="muted" title={rest.map(formatSessionLabel).join(', ')}>
          +{rest.length}
        </Badge>
      ) : null}
    </span>
  );
}
