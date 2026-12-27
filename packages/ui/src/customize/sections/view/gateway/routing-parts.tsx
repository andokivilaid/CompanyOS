'use client';

/**
 * The controls the Routing tab is built from: the provider logo,
 * the searchable model picker (single or ordered multi-select) and the error
 * condition select. `route-strip.tsx` draws one route with them.
 */

import { CaretDownIcon, CheckIcon } from '@phosphor-icons/react';
import { type ComponentProps, type ReactNode, useState } from 'react';

import { useTranslations } from '../../../../i18n';
import { Button } from '../../../../primitives/button';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '../../../../primitives/command';
import { CountBadge } from '../../../../primitives/count-badge';
import { Popover, PopoverContent, PopoverTrigger } from '../../../../primitives/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../primitives/select';
import { cn } from '../../../../internal/lib/utils';
import { ProviderLogo } from '../../../../internal/lib/provider-branding';
import { pickerGroupId } from '../../../../session/models/model-grouping';
import { pickerModelName } from '../../../../session/models/model-tags';
import type { GatewayFallbackChain } from '@kortix/sdk';
import { modelKeyToWire, useProjectModels } from '@kortix/sdk/react';

export const MAX_FALLBACKS = 8;
export const MAX_RULES = 20;

/** One toast for every routing save, so a second pick replaces the first one's Undo. */
export const ROUTING_TOAST = 'model-routing';

/** Adds the model at the end of the chain, or takes it out. A full chain stays as it is. */
export function toggleFallback(models: string[], wire: string): string[] {
  if (models.includes(wire)) return models.filter((model) => model !== wire);
  return models.length < MAX_FALLBACKS ? [...models, wire] : models;
}

export type FallbackMode = 'inherit' | 'custom' | 'disabled';

export type RoutingModel = ReturnType<typeof useProjectModels>[number];

/**
 * A model the project can choose: the project offers it (`enabled`) and its
 * provider is connected for the caller (`available`). Undefined means the
 * catalog does not say, which counts as yes.
 */
export function isSelectableModel(model: RoutingModel): boolean {
  return model.enabled !== false && model.available !== false;
}

export function findModel(models: RoutingModel[], wire: string | null): RoutingModel | undefined {
  if (!wire) return undefined;
  return models.find((model) => modelKeyToWire(model) === wire);
}

/** A model's display name for a wire id, falling back to the id. */
export function modelLabel(models: RoutingModel[], wire: string | null): string {
  if (!wire) return '';
  const match = findModel(models, wire);
  return match ? pickerModelName(match) : wire;
}

export function moveFallback(models: string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  if (index < 0 || index >= models.length || target < 0 || target >= models.length) {
    return models;
  }
  const next = [...models];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function ModelMark({ model }: { model: RoutingModel | undefined }) {
  if (!model) return null;
  return (
    <ProviderLogo
      providerID={pickerGroupId(model)}
      name={model.providerName}
      size="xs"
      className="size-4 rounded-none bg-transparent"
    />
  );
}

/** Said in words, so a backup nobody can reach explains itself without a hover. */
export function NotConnected() {
  const t = useTranslations('gatewayRouting');
  return (
    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap">
      <span aria-hidden className="bg-kortix-orange size-1.5 rounded-full" />
      {t('notConnected')}
    </span>
  );
}

/**
 * Searchable model list in a popover. `multiple` keeps the popover open and
 * numbers the picked models in pick order, so a whole backup chain is built
 * in one visit; single mode closes on pick. `leading` is an extra first row
 * (for example "Auto").
 */
export function ModelPicker({
  models,
  selected,
  onToggle,
  multiple = false,
  exclude = [],
  trigger,
  leading,
  align = 'start',
  disabled,
}: {
  models: RoutingModel[];
  /** Picked wire ids, in order. */
  selected: string[];
  onToggle: (wire: string) => void;
  multiple?: boolean;
  exclude?: string[];
  trigger: ReactNode;
  leading?: { label: string; active: boolean; onSelect: () => void };
  align?: 'start' | 'end';
  disabled?: boolean;
}) {
  const t = useTranslations('gatewayRouting');
  const [open, setOpen] = useState(false);
  const excluded = new Set(exclude);
  const options = models.filter((model) => !excluded.has(modelKeyToWire(model)));

  return (
    <Popover open={disabled ? false : open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        {trigger}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-[min(320px,calc(100vw-1.5rem))] p-0">
        <Command>
          <CommandInput compact placeholder={t('searchModels')} />
          <CommandList className="max-h-80 p-1">
            <CommandEmpty>{t('noModels')}</CommandEmpty>
            {leading ? (
              <CommandItem
                value={`__leading ${leading.label}`}
                onSelect={() => {
                  leading.onSelect();
                  setOpen(false);
                }}
              >
                <span className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{leading.label}</span>
                {leading.active ? <CheckIcon className="size-4 shrink-0" /> : null}
              </CommandItem>
            ) : null}
            {options.map((model) => {
              const wire = modelKeyToWire(model);
              const order = selected.indexOf(wire);
              return (
                <CommandItem
                  key={wire}
                  value={`${pickerModelName(model)} ${model.providerName} ${wire}`}
                  onSelect={() => {
                    onToggle(wire);
                    if (!multiple) setOpen(false);
                  }}
                >
                  <ModelMark model={model} />
                  <span className="min-w-0 flex-1 truncate" title={pickerModelName(model)}>
                    {pickerModelName(model)}
                  </span>
                  {order < 0 ? null : multiple ? (
                    <CountBadge count={order + 1} />
                  ) : (
                    <CheckIcon className="size-4 shrink-0" />
                  )}
                </CommandItem>
              );
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** A picker trigger that shows the chosen model as a chip with a caret. */
export function ModelPickerButton({
  wire,
  models,
  placeholder,
  unavailable,
  className,
  ...props
}: {
  wire: string | null;
  models: RoutingModel[];
  placeholder: string;
  unavailable?: boolean;
} & ComponentProps<typeof Button>) {
  return (
    <Button
      type="button"
      variant="secondary"
      className={cn('max-w-full min-w-0 shrink gap-2', className)}
      {...props}
    >
      {wire ? <ModelMark model={findModel(models, wire)} /> : null}
      <span className="min-w-0 truncate" title={wire ? modelLabel(models, wire) : undefined}>
        {wire ? modelLabel(models, wire) : placeholder}
      </span>
      {unavailable ? <NotConnected /> : null}
      <CaretDownIcon className="text-muted-foreground size-3 shrink-0" />
    </Button>
  );
}

export function ConditionSelect({
  value,
  onChange,
  disabled,
}: {
  value: GatewayFallbackChain['fallbackOn'];
  onChange: (value: GatewayFallbackChain['fallbackOn']) => void;
  disabled?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <Select
      value={value}
      onValueChange={(next) => onChange(next as GatewayFallbackChain['fallbackOn'])}
      disabled={disabled}
    >
      <SelectTrigger
        className="w-auto"
        aria-label={tI18nComplete.raw('text5970362b52d5')}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="transient" description={tI18nComplete.raw('text4b8a51b32252')}>
          {tI18nComplete.raw('text91721aa63069')}
        </SelectItem>
        <SelectItem value="any-error" description={tI18nComplete.raw('textc1e4a1169ac8')}>
          {tI18nComplete.raw('text6e2097e246af')}
        </SelectItem>
      </SelectContent>
    </Select>
  );
}
