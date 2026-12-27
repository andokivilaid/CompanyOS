'use client';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../internal/lib/utils';
import { SkeletonText } from '../../../primitives/skeleton';
import { SkeletonBar, SkeletonButton } from '../../shared/settings-list-skeleton';
import { AGENT_BOUNDARY_COLUMNS } from './agent-boundary-rows';

const NAMES = ['w-32', 'w-28', 'w-24', 'w-36', 'w-28', 'w-20'];

/** The rules of an agent while they load: the summary row, then the "Other agents" table, as `ConnectorTools` draws them. */
export function AgentRulesSkeleton({ agentLabel, toolbar = true }: { agentLabel: string; toolbar?: boolean }) {
  const t = useTranslations('agentRole');
  const rule = <SkeletonBar className="h-7 w-[132px]" />;
  return (
    <div className="space-y-5" aria-hidden data-testid="agent-rules-loading">
      {toolbar ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SkeletonText className="text-sm" barClassName="w-48" />
          <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
            <SkeletonButton className="w-full sm:w-56" />
            <SkeletonButton className="w-72 max-w-full" />
          </div>
        </div>
      ) : null}
      <div className="space-y-2">
        <div className="space-y-0.5">
          <p className="text-foreground text-sm font-medium">{t('agentsTitle')}</p>
          <p className="text-muted-foreground text-xs text-pretty">{t('agentsDescription', { agent: agentLabel })}</p>
        </div>
        <div className="border-border divide-border divide-y rounded-lg border px-3">
          <div className={cn('text-muted-foreground hidden gap-x-6 py-2 text-xs lg:grid', AGENT_BOUNDARY_COLUMNS)}>
            <span className="pl-7">{t('columnAgent')}</span>
            <span className="lg:justify-self-end">{t('columnConfigure')}</span>
            <span className="lg:justify-self-end">{t('columnCall')}</span>
          </div>
          {NAMES.map((name, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length placeholder
            <div key={i} className={cn('grid grid-cols-1 items-center gap-x-6 gap-y-2 py-2.5', AGENT_BOUNDARY_COLUMNS)}>
              <SkeletonText className="pl-7 text-sm" barClassName={name} />
              <div className="flex lg:justify-end">{rule}</div>
              <div className="flex lg:justify-end">{rule}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
