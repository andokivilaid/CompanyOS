'use client';

/**
 * One row of the Review list. Every kind has the same two lines: what it is,
 * then the agent and the session it came from. A row opens its item; in select
 * mode the whole row is the option.
 */

import { agentDisplayName } from '@kortix/shared';
import {
  ClockCountdownIcon as ClockCountdown,
  ShieldCheckIcon as ShieldCheck,
  WarningIcon,
} from '@phosphor-icons/react';
import { memo } from 'react';

import { RiskSignal } from '../../files/project/components/risk-badge';
import { riskReasonLines } from '../../files/project/risk-copy';
import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { cn } from '../../internal/lib/utils';
import { approvalIdentity } from '../../markdown/setup-links/approval-decision';
import { ConnectorAppMark } from '../../markdown/setup-links/connector-handshake';
import { Checkbox } from '../../primitives/checkbox';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { compactAge } from '../sessions/board-grouping';
import { reviewApprovalDenyOnly, reviewApprovalDetails } from './approval-modal';
import { formatExpiresIn } from './review-actions';
import {
  ROW_MERGED_GLYPH,
  ROW_STATUS_GLYPH,
  ROW_TILE,
  ROW_TILE_NEUTRAL,
  reviewKindLabel,
  reviewStatusLabel,
} from './review-meta';
import { ReviewFileGlyph, reviewFilesOf } from './review-file';
import type { ReviewRow } from './review-rows';
import { useSnoozeLabel } from './snooze-menu';
import { segmentForStatus } from './types';

/**
 * Relative time is client-only: it depends on `Date.now()`, which differs between
 * the server render and hydration. Render nothing until mounted so SSR and the
 * first client render agree, then fill it in.
 */
function TimeAgo({ iso, mounted }: { iso: string; mounted: boolean }) {
  const locale = useLocale();
  return <span className="tabular-nums">{mounted ? compactAge(iso, Date.now(), locale) : ''}</span>;
}

/** The 32 px leading tile: the app a call goes to, a change's risk, or the kind's own glyph. */
function RowTile({
  row,
  pending,
  risk,
  className,
}: {
  row: ReviewRow;
  pending: boolean;
  /** "High risk · why": part of the tile's name, since its glyph shows the level. */
  risk: string | null;
  className?: string;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { item } = row;
  const connector = item?.kind === 'approval' ? reviewApprovalDetails(item) : null;
  const who = connector ? approvalIdentity(connector) : null;
  const tile = ROW_TILE[row.kind];
  const file = reviewFilesOf(item)[0];
  const conflicted = item?.kind === 'change' && (item.detail.conflicts?.length ?? 0) > 0;
  const badge = who
    ? { icon: ShieldCheck, className: pending ? 'text-kortix-orange' : 'text-muted-foreground' }
    : conflicted
      ? { icon: WarningIcon, className: 'text-kortix-orange' }
      : null;
  return (
    <span
      className={cn('relative flex size-8 shrink-0', className)}
      aria-label={[reviewKindLabel(row.kind, tI18nComplete), risk].filter(Boolean).join(' · ')}
      role="img"
    >
      {who ? (
        <ConnectorAppMark name={who.connector ?? row.title} slug={who.slug} iconUrl={who.iconUrl} size="md" />
      ) : item?.kind === 'change' && item.risk ? (
        <RiskSignal risk={item.risk} pending={pending} />
      ) : (
        <span
          className={cn(
            'flex size-8 items-center justify-center rounded-lg',
            pending && !file ? tile.tint : ROW_TILE_NEUTRAL,
          )}
        >
          {file ? <ReviewFileGlyph file={file} /> : <tile.icon className="size-4" />}
        </span>
      )}
      {badge ? (
        <span className="bg-background absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full">
          <badge.icon weight="fill" className={cn('size-3', badge.className)} />
        </span>
      ) : null}
    </span>
  );
}

function Warning({ children }: { children: string }) {
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs">
      <WarningIcon aria-hidden className="text-kortix-orange size-3.5 shrink-0" />
      <span className="truncate">{children}</span>
    </span>
  );
}

export const ReviewListRow = memo(function ReviewListRow({
  row,
  idx,
  mounted,
  focused,
  active,
  fresh,
  group,
  calm = false,
  onOpen,
  onIntent,
  note,
  doneNote,
  hasSelection,
  selectionChecked,
  selectionSelecting,
  selectionDisabled,
  onToggleSelect,
}: {
  row: ReviewRow;
  idx: number;
  mounted: boolean;
  /** The keyboard cursor sits here. */
  focused: boolean;
  /** This row is the one open in the detail pane. */
  active: boolean;
  /** Arrived on the last poll, not yet seen by the person. */
  fresh: boolean;
  /** The heading above already names this fact, so the row does not repeat it. */
  group: 'none' | 'agent' | 'session';
  /** In the sidebar a row says what and who; the open item names its session. */
  calm?: boolean;
  onOpen: (id: string) => void;
  /** Hover or focus: the person may open it next, so its pane data loads now. */
  onIntent?: (row: ReviewRow) => void;
  /** Why a bulk action skipped this row. It replaces the row's facts. */
  note?: string;
  /** A finished item's line: "Merge undone", "Approved by Finance". */
  doneNote?: string | null;
  /** Flat selection props so memo holds across unrelated renders. */
  hasSelection: boolean;
  selectionChecked: boolean;
  selectionSelecting: boolean;
  selectionDisabled: boolean;
  onToggleSelect: (id: string, range: boolean) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tBulk = useTranslations('hardcodedUi.reviewBulk');
  const tReview = useTranslations('hardcodedUi.approvalPage');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const locale = useLocale();
  const { item } = row;
  const segment = item ? segmentForStatus(item.status) : 'needs_you';
  const pending = segment === 'needs_you';
  const number = item?.kind === 'change' ? item.detail.number : undefined;
  const selecting = hasSelection && selectionSelecting;
  const selectable = hasSelection && !selectionDisabled;
  // A change says high risk once, with its leading red square.
  const highRisk = segment !== 'done' && row.risk === 'high' && row.kind !== 'change';
  const glyph = item
    ? item.kind === 'change' && item.status === 'approved'
      ? ROW_MERGED_GLYPH
      : ROW_STATUS_GLYPH[item.status]
    : null;
  const expires = mounted && item?.kind === 'approval' && segment !== 'done' ? formatExpiresIn(item.expiresAt, locale) : null;
  const agent = group === 'agent' ? null : row.agent;
  const snoozeLabel = useSnoozeLabel();
  const snooze = item?.snooze;
  // Under an agent's name the session tells its rows apart.
  const session = (calm && group !== 'agent') || group === 'session' || !row.sessionId ? null : (row.sessionTitle ?? null);

  // A medium or high change says why on its leading slot.
  const risk =
    item?.kind === 'change' && (item.risk === 'medium' || item.risk === 'high')
      ? [
          tRisk(`level.${item.risk}`),
          riskReasonLines(item.detail, (key, values) => tRisk(key as never, values as never))[0],
        ]
          .filter(Boolean)
          .join(' · ')
      : null;

  // One fixed 32 px slot: the tile, swapped for the checkbox on row hover and
  // for the whole of select mode. Nothing shifts.
  const tile = (
    <RowTile
      row={row}
      pending={pending}
      risk={risk}
      className={cn(selectable && !selecting && 'group-focus-within/row:hidden group-hover/row:hidden')}
    />
  );
  const slot = (
    <span className="flex size-8 shrink-0 items-center justify-center">
      {!selectable ? (
        tile
      ) : selecting ? (
        <Checkbox checked={selectionChecked} tabIndex={-1} aria-hidden className="pointer-events-none" />
      ) : (
        <>
          {tile}
          <Checkbox
            checked={false}
            aria-label={tBulk('selectRow', { title: row.title })}
            onClick={(e) => {
              // The row's own state decides; the checkbox skips its toggle.
              e.preventDefault();
              onToggleSelect(row.id, e.shiftKey);
            }}
            className="hidden group-focus-within/row:flex group-hover/row:flex"
          />
        </>
      )}
    </span>
  );
  // On the slot, not the glyph: hover swaps the glyph for the checkbox.
  const leading = risk ? (
    <Hint label={risk} side="top">
      {slot}
    </Hint>
  ) : (
    slot
  );

  // A row with nothing more to say is one line, centred on its tile.
  const denyOnly = !!(pending && item && reviewApprovalDenyOnly(item));
  const single = !(note || denyOnly || agent || expires || snooze || doneNote || session);

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        {fresh ? (
          <span
            aria-label={tI18nComplete.raw('text18fdd549b2ed')}
            role="img"
            className="bg-kortix-blue size-1.5 shrink-0 rounded-full"
          />
        ) : null}
        <span
          title={row.title}
          className={cn(
            'min-w-0 flex-1 truncate text-sm',
            pending || fresh ? 'text-foreground font-medium' : 'text-muted-foreground',
          )}
        >
          {row.title}
        </span>
        {number != null && (
          <span className="text-muted-foreground shrink-0 text-right text-xs tabular-nums">#{number}</span>
        )}
      </span>
      {single ? null : (
      <span className="mt-0.5 flex min-h-4 min-w-0 items-center">
        {note ? (
          <Warning>{note}</Warning>
        ) : denyOnly ? (
          // Nothing to review: the pane offers only Deny, so the row says so.
          <Warning>{tReview('canOnlyBeDenied')}</Warning>
        ) : (
          // The last fact (the session) gives way first: "Version 2" stays whole.
          <InlineMeta className="flex-nowrap gap-1.5 overflow-hidden *:not-last:shrink-0">
            {agent ? (
              <span className="flex min-w-0 items-center gap-1">
                <AgentMark slug={agent} hint={false} />
                <span className="truncate" title={agentDisplayName(agent)}>{agentDisplayName(agent)}</span>
              </span>
            ) : null}
            {expires ? (
              <span className="flex shrink-0 items-center gap-1">
                {expires.soon ? (
                  <ClockCountdown aria-hidden className="text-kortix-orange size-3.5 shrink-0" />
                ) : null}
                <span className="shrink-0 tabular-nums">{tReview('expiresIn', { time: expires.time })}</span>
              </span>
            ) : null}
            {snooze ? <span className="shrink-0">{snoozeLabel(snooze.until)}</span> : null}
            {doneNote ? <span className="truncate">{doneNote}</span> : null}
            {session ? <span className="truncate" title={session}>{session}</span> : null}
          </InlineMeta>
        )}
      </span>
      )}
    </>
  );

  // Right column: how old it is, and where it stands once it no longer waits on a person.
  const trailing = (
    <span className="text-muted-foreground flex h-5 min-w-8 shrink-0 items-center justify-end gap-1 text-xs tabular-nums">
      {highRisk ? (
        <Hint label={tBulk('riskHigh')} side="top">
          <WarningIcon weight="fill" aria-label={tBulk('riskHigh')} className="text-kortix-orange size-3.5 shrink-0" />
        </Hint>
      ) : null}
      {glyph && item && !pending && row.kind !== 'change' ? (
        <Hint label={reviewStatusLabel(item.status, tI18nComplete)} side="top">
          <span role="img" aria-label={reviewStatusLabel(item.status, tI18nComplete)} className="flex shrink-0">
            <glyph.icon className={cn('size-3.5 shrink-0', glyph.className)} />
          </span>
        </Hint>
      ) : null}
      <TimeAgo iso={row.at} mounted={mounted} />
    </span>
  );

  const rowClass = cn('relative flex gap-2 rounded-lg px-2 py-1.5', single ? 'items-center' : 'items-start');

  // Select mode: the whole row is the option, with no open button inside it to steal the click.
  if (selecting) {
    return (
      <li
        data-idx={idx}
        data-item-id={row.id}
        role="option"
        aria-selected={selectionChecked}
        aria-disabled={selectionDisabled || undefined}
        tabIndex={selectable ? 0 : -1}
        onClick={selectable ? (e) => onToggleSelect(row.id, e.shiftKey) : undefined}
        onKeyDown={(e) => {
          if (selectable && (e.key === ' ' || e.key === 'Enter')) {
            e.preventDefault();
            onToggleSelect(row.id, e.shiftKey);
          }
        }}
        className={cn(
          rowClass,
          'focus-visible:ring-ring outline-none select-none focus-visible:ring-2',
          focused || selectionChecked ? 'bg-active' : selectable && 'hover:bg-hover',
          selectable && 'cursor-pointer',
        )}
      >
        {leading}
        <span className="min-w-0 flex-1">{body}</span>
        {trailing}
      </li>
    );
  }

  return (
    <li
      data-idx={idx}
      data-item-id={row.id}
      data-testid={row.ask ? 'review-ask-row' : row.request ? 'review-request-row' : undefined}
      aria-current={active || undefined}
      onPointerEnter={onIntent ? () => onIntent(row) : undefined}
      onFocus={onIntent ? () => onIntent(row) : undefined}
      className={cn('group/row', rowClass, active ? 'bg-active' : focused ? 'bg-hover' : 'hover:bg-hover')}
    >
      {leading}
      <button
        type="button"
        data-row-open
        onClick={() => onOpen(row.id)}
        className="focus-visible:ring-ring min-w-0 flex-1 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
      >
        {body}
      </button>
      {trailing}
    </li>
  );
});
