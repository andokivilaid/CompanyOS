'use client';

/**
 * One route on one line, read left to right: the model that runs, then each
 * backup in the order it is tried. The Routing tab draws the workspace, every
 * agent and every exception with it, and the agent page draws its own.
 */

import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CaretDownIcon,
  PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import type { GatewayFallbackChain } from '@kortix/sdk';
import { type ReactNode, useRef } from 'react';

import { useTranslations } from '../../../../i18n';
import { cn } from '../../../../internal/lib/utils';
import { Button } from '../../../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../../primitives/dropdown-menu';
import {
  findModel,
  isSelectableModel,
  ModelMark,
  ModelPicker,
  modelLabel,
  moveFallback,
  NotConnected,
  type RoutingModel,
  toggleFallback,
} from './routing-parts';
import { useReorderMotion } from './use-reorder-motion';

export function Then({ className }: { className?: string }) {
  return (
    <ArrowRightIcon
      aria-hidden
      className={cn('text-muted-foreground size-3.5 shrink-0 rtl:rotate-180', className)}
    />
  );
}

/** A section heading that keeps its action on the same line at phone width. */
export function RoutingHead({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3">
      <h3 className="min-w-0 truncate text-sm font-medium">{title}</h3>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

function ModelFace({
  wire,
  models,
  unavailable,
}: {
  wire: string;
  models: RoutingModel[];
  unavailable?: boolean;
}) {
  return (
    <>
      <ModelMark model={findModel(models, wire)} />
      <span className="min-w-0 truncate" title={modelLabel(models, wire)}>
        {modelLabel(models, wire)}
      </span>
      {unavailable ? <NotConnected /> : null}
    </>
  );
}

/** Everything one backup can do: its place in the order, and leaving it. */
function BackupMenu({
  wires,
  index,
  onChange,
  onRemoved,
  children,
}: {
  wires: string[];
  index: number;
  onChange: (wires: string[]) => void;
  /** Runs once the menu has closed after a removal, when its own button is gone. */
  onRemoved: () => void;
  children: ReactNode;
}) {
  const t = useTranslations('gatewayRouting');
  const removed = useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          if (!removed.current) return;
          event.preventDefault();
          onRemoved();
        }}
      >
        <DropdownMenuItem
          disabled={index === 0}
          onSelect={() => onChange(moveFallback(wires, index, -1))}
        >
          <ArrowUpIcon /> {t('tryEarlier')}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={index === wires.length - 1}
          onSelect={() => onChange(moveFallback(wires, index, 1))}
        >
          <ArrowDownIcon /> {t('tryLater')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => {
            removed.current = true;
            onChange(wires.filter((_, other) => other !== index));
          }}
        >
          <TrashIcon /> {t('remove')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RouteStrip({
  primary,
  primaryControl,
  chain,
  models,
  availability,
  onChange,
  end,
}: {
  primary: string | null;
  /** Replaces the plain first model, for a route whose first model can change. */
  primaryControl?: ReactNode;
  chain: GatewayFallbackChain;
  models: RoutingModel[];
  availability: Record<string, boolean>;
  /** Absent: the route is read-only. */
  onChange?: (chain: GatewayFallbackChain) => void;
  end?: ReactNode;
}) {
  const t = useTranslations('gatewayRouting');
  // A default changed later can match a backup. The gateway never tries a model twice.
  const wires = chain.models.filter((wire) => wire !== primary);
  const change = onChange && ((next: string[]) => onChange({ ...chain, models: next }));
  const add = useRef<HTMLButtonElement>(null);
  const row = useReorderMotion<HTMLDivElement>(wires);
  return (
    <div ref={row} className="flex min-w-0 flex-wrap items-center gap-2">
      {primaryControl ??
        (primary ? (
          <span className="inline-flex min-h-8 max-w-full min-w-0 items-center gap-2 text-sm">
            <ModelFace
              wire={primary}
              models={models}
              unavailable={availability[primary] === false}
            />
          </span>
        ) : null)}
      {wires.map((wire, index) => {
        const face = (
          <ModelFace wire={wire} models={models} unavailable={availability[wire] === false} />
        );
        return (
          <span
            key={wire}
            data-item={wire}
            className="inline-flex max-w-full min-w-0 items-center gap-2"
          >
            {primary || index ? <Then /> : null}
            {change ? (
              <BackupMenu
                wires={wires}
                index={index}
                onChange={change}
                onRemoved={() => add.current?.focus()}
              >
                <Button type="button" variant="secondary" className="min-w-0 shrink">
                  {face}
                  <CaretDownIcon className="text-muted-foreground" />
                </Button>
              </BackupMenu>
            ) : (
              <span className="inline-flex min-h-8 min-w-0 items-center gap-2 text-sm">{face}</span>
            )}
          </span>
        );
      })}
      {wires.length === 0 ? (
        <span className="text-muted-foreground inline-flex min-h-8 items-center gap-2 text-sm">
          <Then />
          {t('errorShown')}
        </span>
      ) : null}
      {change ? (
        <ModelPicker
          multiple
          models={models.filter(isSelectableModel)}
          selected={wires}
          exclude={primary ? [primary] : []}
          onToggle={(wire) => change(toggleFallback(wires, wire))}
          trigger={
            <Button
              ref={add}
              type="button"
              variant="ghost"
              size={wires.length ? 'icon' : 'default'}
              aria-label={t('addBackup')}
              className="text-muted-foreground"
            >
              <PlusIcon />
              {wires.length ? null : t('addBackup')}
            </Button>
          }
        />
      ) : null}
      {end}
    </div>
  );
}
