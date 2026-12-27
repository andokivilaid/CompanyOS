'use client';

/**
 * What a person can do to many reviews at once: the rows of the page's ⋯ menu,
 * and the dialog that dismisses the changes nobody came back to.
 */

import {
  CardsIcon,
  CheckSquareIcon,
  ClockCounterClockwiseIcon,
  DotsThreeIcon,
  GitMergeIcon,
  RowsIcon,
} from '@phosphor-icons/react';
import { agentDisplayName } from '@kortix/shared';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Hint } from '../../primitives/hint';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { changesOlderThan, type ReviewRow } from './review-rows';

export interface ReviewPageMenuProps {
  /** Absent: this viewer decides nothing, so there is nothing to select. */
  onSelect?: () => void;
  /** Absent: this viewer merges nothing. */
  onMergeLowRisk?: (agent?: string) => void;
  /** The same changes by agent. Two or more agents: the row opens to one line each. */
  lowRiskByAgent?: ReadonlyMap<string, number>;
  /** How many low-risk changes are ready. Zero: the row stays and says why it is off. */
  lowRiskCount: number;
  /** Absent: this viewer dismisses nothing. */
  onDismissOld?: () => void;
  /** Needs you as cards, one at a time, where the list is in the sidebar. */
  cards?: { label: string; on: boolean; toggle: () => void };
  busy?: boolean;
}

export function hasPageMenu(props: ReviewPageMenuProps): boolean {
  return !!(props.onSelect || props.onMergeLowRisk || props.onDismissOld || props.cards);
}

/** The rows alone, for a change's own ⋯ menu: one bar holds one ⋯. */
export function ReviewPageMenuRows({ onSelect, onMergeLowRisk, lowRiskCount, lowRiskByAgent, onDismissOld, cards, busy }: ReviewPageMenuProps) {
  const t = useTranslations('hardcodedUi.reviewPage');
  return (
    <>
      {onSelect ? (
        <DropdownMenuItem data-testid="review-menu-select" onSelect={onSelect}>
          <CheckSquareIcon />
          {t('menu.select')}
        </DropdownMenuItem>
      ) : null}
      {onMergeLowRisk && lowRiskCount > 0 && lowRiskByAgent && lowRiskByAgent.size > 1 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="review-menu-merge" disabled={busy}>
            <GitMergeIcon />
            {t('menu.mergeLowRisk')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onSelect={() => onMergeLowRisk()}>
              <GitMergeIcon />
              {t('menu.allAgents')}
              <span className="text-muted-foreground ms-auto ps-4 tabular-nums">{lowRiskCount}</span>
            </DropdownMenuItem>
            {[...lowRiskByAgent].map(([agent, count]) => (
              <DropdownMenuItem key={agent} data-testid="review-menu-merge-agent" onSelect={() => onMergeLowRisk(agent)}>
                <AgentMark slug={agent} size={14} hint={false} />
                {agentDisplayName(agent)}
                <span className="text-muted-foreground ms-auto ps-4 tabular-nums">{count}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : onMergeLowRisk ? (
        <DropdownMenuItem data-testid="review-menu-merge" disabled={busy || lowRiskCount === 0} onSelect={() => onMergeLowRisk()}>
          <GitMergeIcon />
          {lowRiskCount === 0 ? t('menu.nothingLowRisk') : t('menu.mergeLowRisk')}
        </DropdownMenuItem>
      ) : null}
      {onDismissOld ? (
        <DropdownMenuItem data-testid="review-menu-dismiss-old" disabled={busy} onSelect={onDismissOld}>
          <ClockCounterClockwiseIcon />
          {t('old.title')}
        </DropdownMenuItem>
      ) : null}
      {cards ? (
        <DropdownMenuItem data-testid="review-menu-cards" onSelect={cards.toggle}>
          {cards.on ? <RowsIcon /> : <CardsIcon />}
          {cards.label}
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

export function ReviewPageMenu(props: ReviewPageMenuProps) {
  const t = useTranslations('hardcodedUi.reviewPage');
  if (!hasPageMenu(props)) return null;
  return (
    <DropdownMenu>
      <Hint label={t('menu.title')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="review-page-menu"
            aria-label={t('menu.title')}
            className="text-muted-foreground hover:text-foreground data-[state=open]:bg-accent shrink-0"
          >
            <DotsThreeIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start">
        <ReviewPageMenuRows {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Titles of what a bulk action touches, in one bordered list. */
export function ReviewTitleList({ rows }: { rows: readonly { id: string; number?: number | null; title: string; note?: ReactNode }[] }) {
  return (
    <ul className="divide-border max-h-60 w-full min-w-0 divide-y overflow-y-auto rounded-lg border text-left">
      {rows.map((row) => (
        <li key={row.id} className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">
          <span className="text-foreground min-w-0 flex-1 truncate">{row.title}</span>
          {row.number != null ? <span className="text-muted-foreground shrink-0 tabular-nums">#{row.number}</span> : null}
          {row.note}
        </li>
      ))}
    </ul>
  );
}

export function changeNumber(row: ReviewRow): number | null {
  return row.item?.kind === 'change' ? (row.item.detail.number ?? null) : null;
}

const AGES = [7, 14, 30] as const;

/**
 * Dismiss old changes: how old, then the exact changes, then the button that
 * names how many. This dialog is the confirmation.
 */
export function DismissOldDialog({
  open,
  onOpenChange,
  rows,
  partial,
  filtered,
  auto,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Every change the viewer may dismiss in the filters in effect. Null while they load. */
  rows: readonly ReviewRow[] | null;
  /** How many items were read when the list stopped short of the end. */
  partial: number | null;
  filtered: boolean;
  /** The setting that does this on its own after `days`. */
  auto?: (days: number) => ReactNode;
  onConfirm: (ids: string[]) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const [days, setDays] = useState<number>(14);
  const old = rows ? changesOlderThan(rows, days) : [];
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-md" data-testid="review-dismiss-old">
        <ModalHeader>
          <ModalTitle>{t('old.title')}</ModalTitle>
          <ModalDescription>{t('old.description')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm">{t('old.olderThan')}</span>
            <Tabs value={String(days)} onValueChange={(value) => setDays(Number(value))}>
              <TabsList variant="secondary" size="xs" aria-label={t('old.olderThan')}>
                {AGES.map((age) => (
                  <TabsTrigger key={age} value={String(age)} className={ACTIVE_TAB}>
                    {t('old.days', { count: age })}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          {rows === null ? (
            <div className="flex h-24 items-center justify-center">
              <Loading className="size-4" />
            </div>
          ) : old.length === 0 ? (
            <p className="text-muted-foreground py-6 text-center text-sm">{t('old.none')}</p>
          ) : (
            <>
              <p className="text-sm tabular-nums">{t('old.count', { count: old.length })}</p>
              <ReviewTitleList rows={old.map((row) => ({ id: row.id, title: row.title, number: changeNumber(row) }))} />
            </>
          )}
          {filtered || partial !== null ? (
            <p className="text-muted-foreground text-xs">
              {[filtered ? t('old.filtered') : null, partial !== null ? t('partial', { count: partial }) : null].filter(Boolean).join(' ')}
            </p>
          ) : null}
          {auto?.(days)}
        </ModalBody>
        <ModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('old.cancel')}
          </Button>
          <Button
            variant="destructive"
            data-testid="review-dismiss-old-confirm"
            disabled={old.length === 0}
            onClick={() => onConfirm(old.map((row) => row.id))}
          >
            {old.length === 0 ? t('old.title') : t('old.confirm', { count: old.length })}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/** The marked tab of Review's small tab lists. */
export const ACTIVE_TAB = 'data-[state=active]:bg-action data-[state=active]:text-action-foreground';
