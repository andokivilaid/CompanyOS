'use client';

/**
 * The one filter menu for every list. Each row names a filter and shows its
 * value; hovering it opens its choices beside it. A chosen row has its check on
 * the right, several can be on at once, and the menu stays open while picking.
 * A long list of choices has a search field on top.
 */

import { Menu } from '@base-ui/react/menu';
import { CalendarBlankIcon, CalendarDotsIcon, CheckIcon, FunnelSimpleIcon, MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { type ReactNode, useState } from 'react';
import type { DateRange } from 'react-day-picker';

import { useLocale, useTranslations } from '../i18n';
import { cn } from '../lib/utils';
import { Button } from './button';
import { Calendar } from './calendar';
import { useDrawerViewport } from './drawer';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './dropdown-menu';
import { inSince, SINCE_PRESETS, type Since } from './filter-menu-since';
import { Hint } from './hint';

export interface FilterOption {
  value: string;
  label: string;
  icon?: ReactNode;
  /** How many rows this choice holds. */
  count?: number;
}

export interface FilterFacet {
  key: string;
  label: string;
  icon: ReactNode;
  options: FilterOption[];
  value: readonly string[];
  /** One choice only: a pick replaces the last one. */
  single?: boolean;
  onChange: (next: string[]) => void;
}

/** From this many choices on, a list has a search field. */
const SEARCH_FROM = 8;

/** A choice with its check on the right. The menu stays open. */
export function FilterChoice({ option, checked, onPick, ...data }: {
  option: FilterOption;
  checked: boolean;
  onPick: () => void;
  [data: `data-${string}`]: string;
}) {
  return (
    <DropdownMenuCheckboxItem
      reverse
      indicator="check"
      checked={checked}
      onCheckedChange={onPick}
      onSelect={(event) => event.preventDefault()}
      textValue={option.label}
      {...data}
    >
      {option.icon}
      <span className="min-w-0 truncate">{option.label}</span>
      {option.count === undefined ? null : (
        <span className="text-muted-foreground ms-auto ps-4 text-xs tabular-nums">{option.count > 99 ? '99+' : option.count}</span>
      )}
    </DropdownMenuCheckboxItem>
  );
}

function ParentRow({ icon, label, value, testId }: { icon: ReactNode; label: string; value: string; testId?: string }) {
  return (
    <DropdownMenuSubTrigger textValue={label} data-testid={testId}>
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value ? <span className="text-muted-foreground max-w-28 truncate ps-3 tabular-nums">{value}</span> : null}
    </DropdownMenuSubTrigger>
  );
}

const focusOnOpen = (el: HTMLInputElement | null) => {
  if (el) requestAnimationFrame(() => el.focus({ preventScroll: true }));
};

const SEARCH_FIELD = 'placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-base outline-none md:text-sm';

/** The choices, under a search field when there are many. */
function Choices({ facet, testId }: { facet: FilterFacet; testId?: string }) {
  const t = useTranslations('hardcodedUi.filterMenu');
  const drawer = useDrawerViewport();
  const [query, setQuery] = useState('');
  const { options, value, single, onChange } = facet;
  const row = (option: FilterOption) => {
    const checked = value.includes(option.value);
    return (
      <FilterChoice
        key={option.value}
        option={option}
        checked={checked}
        data-filter-choice={`${facet.key}:${option.value}`}
        onPick={() => onChange(single ? [option.value] : checked ? value.filter((v) => v !== option.value) : [...value, option.value])}
      />
    );
  };
  if (options.length < SEARCH_FROM) return <>{options.map(row)}</>;
  const placeholder = t('find', { name: facet.label.toLocaleLowerCase() });
  const needle = query.trim().toLocaleLowerCase();
  const found = drawer ? options.filter((option) => option.label.toLocaleLowerCase().includes(needle)) : options;
  const none = 'text-muted-foreground px-3 py-5 text-center text-sm empty:hidden';
  return (
    <>
      <div className="flex items-center gap-2 border-b px-3">
        <MagnifyingGlassIcon className="text-muted-foreground size-4 shrink-0" />
        {/* A phone's sheet is not a menu: it filters its own rows. */}
        {drawer ? (
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={placeholder} aria-label={placeholder} className={SEARCH_FIELD} />
        ) : (
          <Menu.Input ref={focusOnOpen} placeholder={placeholder} aria-label={placeholder} data-testid={testId && `${testId}-search`} className={SEARCH_FIELD} />
        )}
      </div>
      {drawer ? (
        <div className="max-h-72 overflow-y-auto p-1">
          {found.map(row)}
          {found.length === 0 ? <p className={none}>{t('noResults')}</p> : null}
        </div>
      ) : (
        <>
          <Menu.Empty className={none}>{t('noResults')}</Menu.Empty>
          <Menu.List className="max-h-72 overflow-y-auto p-1 empty:hidden">{found.map(row)}</Menu.List>
        </>
      )}
    </>
  );
}

const summaryOf = ({ options, value }: FilterFacet) =>
  value.length === 0 ? '' : value.length === 1 ? (options.find((option) => option.value === value[0])?.label ?? '1') : String(value.length);

/** One filter: its row, and its choices beside it. */
export function FilterFacetRow({ facet, testId }: { facet: FilterFacet; testId?: string }) {
  const drawer = useDrawerViewport();
  const long = facet.options.length >= SEARCH_FROM;
  const sub = (
    <DropdownMenuSub>
      <ParentRow icon={facet.icon} label={facet.label} value={summaryOf(facet)} testId={testId} />
      <DropdownMenuSubContent className={cn('max-w-72 min-w-52', long && 'p-0')}>
        <Choices facet={facet} testId={testId} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
  return long && !drawer ? <Menu.FilterProvider>{sub}</Menu.FilterProvider> : sub;
}

function useDayLabel() {
  const locale = useLocale();
  return (date: Date, year = true) =>
    date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' as const } : {}) });
}

/** Two clicks pick the days; From and To say them, and Apply uses them. */
function CustomRange({ value, onApply }: { value: Since | null; onApply: (next: Since) => void }) {
  const t = useTranslations('hardcodedUi.filterMenu');
  const label = useDayLabel();
  const [range, setRange] = useState<DateRange | undefined>(value?.preset === 'custom' ? { from: value.from, to: value.to } : undefined);
  return (
    <>
      {/* Letters and arrows belong to the calendar here, not to the menu. */}
      <div onKeyDown={(event) => { if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation(); }}>
        <Calendar
          mode="range"
          fixedWeeks={false}
          defaultMonth={range?.to ?? range?.from ?? new Date()}
          disabled={{ after: new Date() }}
          selected={range}
          onSelect={(_, picked) =>
            setRange((r) =>
              !r?.from || r.to
                ? { from: picked, to: undefined }
                : picked < r.from
                  ? { from: picked, to: r.from }
                  : { from: r.from, to: picked },
            )
          }
          className="px-2 pt-1 pb-2"
        />
      </div>
      <DropdownMenuSeparator />
      {(['from', 'to'] as const).map((end) => (
        <div key={end} className="flex h-8 items-center justify-between px-2 text-sm">
          <span className="text-muted-foreground">{t(end)}</span>
          <span className={cn('tabular-nums', !range?.[end] && 'text-muted-foreground')}>{range?.[end] ? label(range[end]) : t('none')}</span>
        </div>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-testid="filter-since-apply"
        disabled={!range?.from}
        onSelect={() => onApply({ preset: 'custom', from: range?.from, to: range?.to })}
      >
        <CheckIcon />
        {t('apply')}
      </DropdownMenuItem>
    </>
  );
}

/** Since: Today, Last week, Last month, Older, or the person's own days. */
export function FilterSinceRow({ value, onChange }: { value: Since | null; onChange: (next: Since | null) => void }) {
  const t = useTranslations('hardcodedUi.filterMenu');
  const label = useDayLabel();
  const custom = value?.preset === 'custom' ? [value.from, value.to].flatMap((day) => (day ? [label(day, false)] : [])).join(' – ') : '';
  return (
    <DropdownMenuSub>
      <ParentRow icon={<CalendarDotsIcon />} label={t('since')} value={!value ? '' : value.preset === 'custom' ? custom : t(value.preset)} testId="filter-since" />
      <DropdownMenuSubContent className="min-w-44">
        {SINCE_PRESETS.map((preset) => (
          <FilterChoice
            key={preset}
            option={{ value: preset, label: t(preset), icon: <CalendarBlankIcon /> }}
            checked={value?.preset === preset}
            data-filter-choice={`since:${preset}`}
            onPick={() => onChange(value?.preset === preset ? null : { preset })}
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <ParentRow icon={<CalendarBlankIcon />} label={t('custom')} value={custom} testId="filter-since-custom" />
          <DropdownMenuSubContent className="min-w-0">
            <CustomRange value={value} onApply={onChange} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function FilterMenu({ label, activeLabel, active, facets, since, view, onClear, onOpen, onClose, testId = 'filter', align = 'end' }: {
  /** The button's name, and its name while a filter is on. */
  label: string;
  activeLabel?: string;
  active: boolean;
  facets: FilterFacet[];
  since?: { value: Since | null; onChange: (next: Since | null) => void };
  /** Rows that arrange the list and narrow nothing: sort, group. */
  view?: FilterFacet[];
  onClear: () => void;
  onOpen?: () => void;
  onClose?: () => void;
  testId?: string;
  align?: 'start' | 'end';
}) {
  const t = useTranslations('hardcodedUi.filterMenu');
  return (
    <DropdownMenu onOpenChange={(open) => (open ? onOpen?.() : onClose?.())}>
      <Hint label={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid={testId}
            aria-label={active ? (activeLabel ?? label) : label}
            className={cn('data-[state=open]:bg-accent relative shrink-0', active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
          >
            <FunnelSimpleIcon />
            {active ? <span aria-hidden className="bg-kortix-blue absolute end-0.5 top-0.5 size-1.5 rounded-full" /> : null}
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align={align} className="min-w-60">
        {facets.map((facet) => <FilterFacetRow key={facet.key} facet={facet} testId={`${testId}-${facet.key}`} />)}
        {since ? <FilterSinceRow {...since} /> : null}
        {view?.length ? <DropdownMenuSeparator /> : null}
        {view?.map((facet) => <FilterFacetRow key={facet.key} facet={facet} testId={`${testId}-${facet.key}`} />)}
        {active ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid={`${testId}-clear`} onSelect={(event) => { event.preventDefault(); onClear(); }}>
              <XIcon />
              {t('clear')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export { inSince, type Since };
