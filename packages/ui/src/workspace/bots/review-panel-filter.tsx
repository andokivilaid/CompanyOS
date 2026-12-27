'use client';

import { useBots } from '@kortix/sdk/react';
import { ArrowsDownUpIcon, CalendarDotsIcon, CircleDashedIcon, FunnelSimpleIcon, ShapesIcon, XIcon } from '@phosphor-icons/react';
import type { ComponentProps, ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { AgentIcon } from '../../icons';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { ReviewCalendar } from '../review/review-calendar';
import type { PanelScope } from './agent-panel-context';
import { REVIEW_KINDS, REVIEW_SORTS, REVIEW_STATUSES, toggleAgent, type ReviewDirection, type ReviewSort, type useReviewPanelView } from './review-panel-view';

/** Several can be on, so the menu stays open. */
const Check = (props: ComponentProps<typeof DropdownMenuCheckboxItem>) => (
  <DropdownMenuCheckboxItem indicator="checkbox" {...props} onSelect={(event) => event.preventDefault()} />
);
const Choice = (props: ComponentProps<typeof DropdownMenuRadioItem>) => <DropdownMenuRadioItem {...props} onSelect={(event) => event.preventDefault()} />;

function Facet({ icon, label, value, count = 0, className, children }: { icon: ReactNode; label: string; value?: string; count?: number; className?: string; children: ReactNode }) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {value ? <span className="text-muted-foreground truncate text-xs">{value}</span> : null}
        {count > 0 ? <CountBadge count={count} /> : null}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={className}>{children}</DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The Review section's one menu: the order, then which types, statuses, Agents and dates to list. */
export function ReviewPanelFilter({
  projectId,
  own,
  listed,
  view,
  onScope,
}: {
  projectId: string;
  /** This page's Agent. */
  own: string;
  /** The Agents listed now; empty: all of them. */
  listed: readonly string[];
  view: ReturnType<typeof useReviewPanelView>;
  onScope: (scope: PanelScope) => void;
}) {
  const t = useTranslations('botPage.panel');
  const tFilter = useTranslations('hardcodedUi.reviewPage.filter');
  const bots = (useBots(projectId, { archived: true }).data ?? []).filter((bot) => !bot.archived_at);
  const active = view.kinds.length + view.statuses.length + view.agents.length + Number(!!(view.dates.from || view.dates.to));
  const flip = <T,>(on: readonly T[], id: T) => (on.includes(id) ? on.filter((kept) => kept !== id) : [...on, id]);
  const label = active > 0 ? tFilter('active', { count: active }) : tFilter('title');
  return (
    <DropdownMenu>
      <Hint side="bottom" label={label}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={label} className={cn('relative', active > 0 ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}>
            <FunnelSimpleIcon />
            {active > 0 ? <span aria-hidden className="bg-kortix-blue absolute end-1 top-1 size-1.5 rounded-full" /> : null}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="w-64">
        <Facet icon={<ArrowsDownUpIcon />} label={tFilter('sort')} value={t(`reviewFilter.${view.sort}`)}>
          <DropdownMenuRadioGroup value={view.sort} onValueChange={(next) => view.set({ sort: next as ReviewSort })}>
            {REVIEW_SORTS.map((id) => (
              <Choice key={id} value={id}>
                {t(`reviewFilter.${id}`)}
              </Choice>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={view.direction} onValueChange={(next) => view.set({ direction: next as ReviewDirection })}>
            {(['asc', 'desc'] as const).map((id) => (
              <Choice key={id} value={id}>
                {t(`reviewFilter.${id}`)}
              </Choice>
            ))}
          </DropdownMenuRadioGroup>
        </Facet>
        <DropdownMenuSeparator />
        <Facet icon={<ShapesIcon />} label={t('filter.kind')} count={view.kinds.length}>
          {REVIEW_KINDS.map((id) => (
            <Check key={id} checked={view.kinds.includes(id)} onCheckedChange={() => view.set({ kinds: flip(view.kinds, id) })}>
              {t(`reviewKind.${id}`)}
            </Check>
          ))}
        </Facet>
        <Facet icon={<CircleDashedIcon />} label={t('filter.status')} count={view.statuses.length}>
          {REVIEW_STATUSES.map((id) => (
            <Check key={id} checked={view.statuses.includes(id)} onCheckedChange={() => view.set({ statuses: flip(view.statuses, id) })}>
              {t(`reviewStatus.${id}`)}
            </Check>
          ))}
        </Facet>
        <Facet icon={<AgentIcon />} label={t('reviewFilter.agent')} count={listed.length} className="max-h-80 w-60 overflow-y-auto">
          <Check checked={listed.length === 0} onCheckedChange={() => onScope('all')}>
            <span className="flex size-4.5 shrink-0 items-center justify-center">
              <AgentIcon />
            </span>
            {t('scope.all')}
          </Check>
          {bots.map((bot) => {
            const name = bot.agent_name ?? bot.bot_id;
            return (
              <Check
                key={bot.bot_id}
                checked={listed.includes(name)}
                onCheckedChange={() => {
                  const next = toggleAgent(listed, name, own);
                  onScope(next.scope);
                  view.set({ agents: next.agents });
                }}
              >
                <BotMarkTile bot={bot} tile={18} />
                <span className="min-w-0 truncate">{bot.name}</span>
              </Check>
            );
          })}
        </Facet>
        <Facet icon={<CalendarDotsIcon />} label={tFilter('dates')} count={view.dates.from ? 1 : 0} className="w-auto p-0">
          <ReviewCalendar dates={view.dates} setDates={(dates) => view.set({ dates })} />
        </Facet>
        {active > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={view.clear}>
              <XIcon />
              {tFilter('clear')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
