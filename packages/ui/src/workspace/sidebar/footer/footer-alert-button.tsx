'use client';

import { WarningIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { cn } from '../../../internal/lib/utils';
import { Button } from '../../../primitives/button';
import Loading from '../../../primitives/loading';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';
import type { SidebarAlertTone } from './sidebar-alert';

/** One thing in the workspace that needs a fix, or a build that runs (`neutral`). */
export interface FooterAlert {
  key: string;
  tone: SidebarAlertTone;
  /** What happened, in a few words: the button's name and the card's title. */
  label: string;
  /** A `FooterAlertCard`. */
  card: ReactNode;
}

const ICON_TONE: Record<SidebarAlertTone, string> = {
  critical: 'text-kortix-red',
  warning: 'text-kortix-orange',
  info: 'text-kortix-blue',
  neutral: 'text-muted-foreground',
};

/** The details of one problem, quieter than its title. */
export function FooterAlertText({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 text-sm text-pretty break-words">{children}</p>;
}

/** One problem: what happened and when, then the details, then what to press. Everything under the title starts where the title does. */
export function FooterAlertCard({
  tone,
  icon,
  label,
  aside,
  children,
  actions,
}: {
  tone: SidebarAlertTone;
  icon: ReactNode;
  label: string;
  /** When it started ("3h ago"), or where it is ("Line 12"). */
  aside?: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section aria-label={label} className="flex gap-2.5 px-4 py-3.5">
      <span aria-hidden className={cn('flex h-5 w-4 shrink-0 items-center justify-center [&_svg]:size-4', ICON_TONE[tone])}>
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 text-sm leading-5 font-medium text-pretty">{label}</p>
          {aside ? <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{aside}</span> : null}
        </div>
        {children}
        {actions ? <div className="mt-3 flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </section>
  );
}

/**
 * What needs a fix in this workspace, as one icon in the sidebar's bottom bar:
 * a warning sign with the number of problems, red when one of them stops work
 * and orange otherwise. Hover opens the card and a click keeps it, so there is
 * no shorter tooltip that says the same. A build that only runs is a spinner
 * with no number.
 */
export function FooterAlertsButton({
  alerts,
  open,
  onOpenChange,
}: {
  alerts: readonly FooterAlert[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (alerts.length === 0) return null;
  const problems = alerts.filter((alert) => alert.tone !== 'neutral');
  const label = alerts.map((alert) => alert.label).join(', ');
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild openOnHover delay={150} closeDelay={150}>
        <Button type="button" variant="ghost" size="icon" aria-label={label} className="text-muted-foreground hover:text-foreground relative shrink-0">
          {problems.length > 0 ? <WarningIcon /> : <Loading variant="spokes" />}
          {problems.length > 0 ? (
            <span
              aria-hidden
              className={cn(
                'text-background absolute top-0 right-0 flex size-3.5 items-center justify-center rounded-full text-[10px] leading-none font-medium tabular-nums', // audit:allow the count inside a 14px badge
                problems.some((alert) => alert.tone === 'critical') ? 'bg-kortix-red' : 'bg-kortix-orange',
              )}
            >
              {problems.length}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" aria-label={label} className="max-h-(--available-height) w-96 max-w-[calc(100vw-1.5rem)] divide-y overflow-y-auto p-0">
        {alerts.map((alert) => (
          <div key={alert.key}>{alert.card}</div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
