'use client';

/**
 * The pane's risk property as a menu: Low, Medium, High, the current level
 * checked. Picking one sets the risk for the change's current head
 * (`setChangeRequestRisk`); the next push clears it. Raising always works;
 * the server refuses a lower level for anything but documents, tables and
 * images, and the host names its reason in a plain toast.
 */

import { useTranslations } from '../../i18n';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { cn } from '../../internal/lib/utils';
import { RiskBadge, RiskPendingBadge, RiskSignal } from '../../files/project/components/risk-badge';
import { riskReasonLines } from '../../files/project/risk-copy';
import { isHeldRef } from './map';
import type { ReviewItem, ReviewRisk } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;
export type SettableRisk = 'low' | 'medium' | 'high';
const LEVELS: SettableRisk[] = ['low', 'medium', 'high'];

export function RiskMenu({
  item,
  onSetRisk,
}: {
  item: Change;
  /** Absent: the property is plain text (the viewer may not merge, or the change is settled). */
  onSetRisk?: (level: SettableRisk) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewV2.risk');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const waiting = item.status === 'needs_you';
  const rated = item.detail.riskReasons !== undefined || item.detail.riskOverride !== undefined;
  // Kortix rates git changes only: a held config change never gets a rating to wait for.
  if (!rated && isHeldRef(item.detail.advanced.headRef)) return null;
  // Why the change is not low risk, strongest first: the badge names the
  // first reason, the menu lists them all.
  const reasons =
    item.risk === 'medium' || item.risk === 'high'
      ? riskReasonLines(item.detail, (key, values) => tRisk(key as never, values as never))
      : [];
  const badge = rated ? (
    <RiskBadge risk={item.risk} reason={reasons[0]} pending={waiting} />
  ) : (
    <RiskPendingBadge pending={waiting} />
  );
  if (!onSetRisk) return badge;
  const override = item.detail.riskOverride;
  const current: ReviewRisk | null = rated ? item.risk : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="risk-menu"
          aria-label={t('label')}
          className={cn(
            'hover:text-foreground focus-visible:ring-ring duration-fast -mx-1 inline-flex min-w-0 max-w-full items-center rounded-sm px-1 transition-colors focus-visible:ring-2 focus-visible:outline-none',
            '[&_[data-testid=risk-badge]]:hover:text-foreground',
          )}
        >
          {badge}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {LEVELS.map((level) => (
          <DropdownMenuCheckboxItem
            key={level}
            data-level={level}
            checked={current === level}
            onCheckedChange={() => {
              if (current !== level) onSetRisk(level);
            }}
          >
            <RiskSignal risk={level} pending small />
            {tRisk(`level.${level}`)}
          </DropdownMenuCheckboxItem>
        ))}
        {reasons.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <ul data-testid="risk-reasons" className="text-muted-foreground max-w-72 px-2 py-1.5 text-xs text-pretty">
              {reasons.map((reason) => (
                <li key={reason} className="py-0.5">
                  {reason}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {override ? (
          <>
            <DropdownMenuSeparator />
            <p className="text-muted-foreground px-2 py-1.5 text-xs text-pretty">
              {override.byName ? t('setBy', { name: override.byName }) : t('setByPerson')}
              {override.computedRisk && override.computedRisk !== 'none'
                ? ` ${t('computed', { level: tRisk(`level.${override.computedRisk}`) })}`
                : ''}
            </p>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
