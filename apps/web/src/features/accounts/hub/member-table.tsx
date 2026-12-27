'use client';

/**
 * The account Members table, shared with the account Projects pane so a
 * project's people read in the same rows: name · email · role · actions.
 */

import type { ComponentProps, ReactNode } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import type { KebabItem } from '@kortix/ui/access/access/index';
import { Badge } from '@kortix/ui/badge';
import { Button } from '@kortix/ui/button';
import { Checkbox } from '@kortix/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '@kortix/ui/input-group';
import { Plus } from '@kortix/ui/internal/icons/plus';
import Loading from '@kortix/ui/loading';
import { Skeleton } from '@kortix/ui/skeleton';
import { DotsThreeIcon as DotsThree, MagnifyingGlassIcon } from '@phosphor-icons/react';

export type RoleTone = NonNullable<ComponentProps<typeof Badge>['variant']>;

/** Where a role sits in the hierarchy, from the most power to none. */
export type RoleRank = 'owner' | 'admin' | 'manager' | 'member' | 'custom' | 'none';

/**
 * One colour per rank, so the role column reads top-down at a glance
 * (decisions.md, R1): the owner royal purple, an account admin blue, a
 * project manager green, a custom role and a member in neutral ink. Only no
 * access is muted: a member has access, so it never looks like none.
 */
export const ROLE_TONE: Record<RoleRank, RoleTone> = {
  owner: 'royal',
  admin: 'info',
  manager: 'success',
  custom: 'secondary',
  member: 'default',
  none: 'muted',
};

/**
 * The members table: flat rows, no borders, a full-width fill on hover. One grid so every row lines up: select gutter · name · email · role ·
 * actions. The gutter sits OUTSIDE the content edge (the table pulls left by
 * its width), so avatars align with the toolbar above. In a pane narrower than
 * 42rem (`@2xl`, a container query on `AccountPane`) the email
 * column drops.
 */
export const MEMBER_GRID =
  'grid grid-cols-[calc(var(--spacing)*7)_minmax(0,1fr)_minmax(0,9rem)_2rem] items-center pr-1 @2xl:grid-cols-[calc(var(--spacing)*7)_minmax(0,1fr)_minmax(0,18rem)_11rem_2rem]';

/**
 * The Roles table on the same row recipe: role · scope · description · type ·
 * actions. The description takes the free width, so a role's one-line summary
 * reads whole; Type is one badge wide. In a pane narrower than 42rem scope and
 * description drop, as the email column does.
 */
export const ROLE_GRID =
  'grid grid-cols-[calc(var(--spacing)*7)_minmax(0,1fr)_7rem_2rem] items-center pr-1 @2xl:grid-cols-[calc(var(--spacing)*7)_minmax(0,13rem)_minmax(0,8rem)_minmax(0,1fr)_7rem_2rem]';

/** The Roles table has a Scope column after the name; every other People table has not. */
function hasScopeColumn(grid: string): boolean {
  return grid === ROLE_GRID;
}

/**
 * The toolbar of every People tab (Members, Groups, Roles): search on the
 * left at one width, an optional filter beside it, the tab's one action
 * pushed right. One component, so switching tabs moves neither the search
 * field nor the button.
 */
export function PeopleToolbar({
  search,
  onSearchChange,
  placeholder,
  searchDisabled = false,
  filter,
  action,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  placeholder: string;
  /** Nothing to search yet (no rows): the field keeps its place, inert. */
  searchDisabled?: boolean;
  filter?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <InputGroupSearch className="w-full max-w-90">
        <InputGroupSearchIcon className="left-2.5">
          <MagnifyingGlassIcon className="size-4" />
        </InputGroupSearchIcon>
        <InputGroupSearchInput
          className="pl-8 text-sm"
          placeholder={placeholder}
          value={search}
          disabled={searchDisabled}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        {search ? <InputGroupSearchClear onClick={() => onSearchChange('')} /> : null}
      </InputGroupSearch>
      {filter}
      {action ? <div className="ml-auto flex shrink-0 items-center gap-3">{action}</div> : null}
    </div>
  );
}

/**
 * The toolbar's action: a secondary `+ Label` button. `disabledHint` renders
 * it disabled with its reason on hover (an Enterprise gate).
 */
export function PeopleToolbarAction({
  label,
  onClick,
  disabledHint,
}: {
  label: string;
  onClick: () => void;
  disabledHint?: string;
}) {
  const button = (
    <Button variant="secondary" className="shrink-0 gap-1.5" onClick={onClick} disabled={!!disabledHint}>
      <Plus className="size-3.5" />
      {label}
    </Button>
  );
  if (!disabledHint) return button;
  return (
    <Hint label={disabledHint} side="top" className="max-w-xs">
      <span className="inline-flex">{button}</span>
    </Hint>
  );
}

/** The name cell's handle: the email's local part, else the label. */
export function memberHandle(email: string | null | undefined, fallback: string): string {
  return email?.split('@')[0] || fallback;
}

export interface MemberSelect {
  /** Any row is selected: show every checkbox, not just the hovered one. */
  visible: boolean;
  checked: boolean | 'indeterminate';
  onCheckedChange: () => void;
  label: string;
}

function SelectCell({ select }: { select?: MemberSelect }) {
  return (
    <span role="cell" className="relative z-10 flex items-center justify-center">
      {select ? (
        <Checkbox
          checked={select.checked}
          onCheckedChange={select.onCheckedChange}
          onClick={(event) => event.stopPropagation()}
          aria-label={select.label}
          className={cn(
            // A 32px hit area: the pseudo-element takes the clicks.
            "relative after:absolute after:-inset-2 after:content-['']",
            !select.visible && 'opacity-0 group-hover/member:opacity-100 focus-visible:opacity-100',
          )}
        />
      ) : null}
    </span>
  );
}

export function MemberTableHead({
  select,
  nameHeader,
  emailHeader,
  roleHeader,
  grid = MEMBER_GRID,
}: {
  select?: MemberSelect;
  /** The column template: `MEMBER_GRID` (default) or `ROLE_GRID` (adds Scope). */
  grid?: string;
  /** Column titles. Default to "Name", "Email" and "Role". */
  nameHeader?: ReactNode;
  emailHeader?: ReactNode;
  roleHeader?: ReactNode;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const head = 'text-muted-foreground truncate text-xs font-medium';
  return (
    <div role="row" className={cn(grid, 'group/member h-9 px-2')}>
      <SelectCell select={select} />
      <span
        role="columnheader"
        aria-sort="ascending"
        className={cn(head, 'flex items-center gap-1')}
      >
        {nameHeader ?? tI18nComplete.raw('textdcd1d5223f73')}
      </span>
      {hasScopeColumn(grid) ? (
        <span role="columnheader" className={cn(head, 'pr-4 @max-2xl:hidden')}>
          {tI18nComplete.raw('textb073f6c68ef8')}
        </span>
      ) : null}
      <span role="columnheader" className={cn(head, '@max-2xl:hidden')}>
        {emailHeader ?? tI18nComplete.raw('text969ccbd3cf63')}
      </span>
      <span role="columnheader" className={head}>
        {roleHeader ?? tI18nComplete.raw('text14736a2eb9f4')}
      </span>
      <span aria-hidden />
    </div>
  );
}

export function MemberTableRow({
  select,
  selected = false,
  pending = false,
  invited = false,
  onOpen,
  openLabel,
  avatar,
  name,
  email,
  tags,
  scope,
  role,
  roleCell,
  roleTone: tone = 'muted',
  kebab,
  kebabLabel,
  grid = MEMBER_GRID,
  emailTitle,
}: {
  select?: MemberSelect;
  /** The column template, the same one the head uses. */
  grid?: string;
  /** The full text of the second column, on hover, when it may truncate. */
  emailTitle?: string;
  selected?: boolean;
  pending?: boolean;
  /** A pending invite: muted name. */
  invited?: boolean;
  /** Row click: opens the member's access panel. */
  onOpen?: () => void;
  /** The open button's accessible name; the email by default. */
  openLabel?: string;
  avatar: ReactNode;
  name: string;
  email: string;
  tags?: ReactNode;
  /** The Scope cell of a `ROLE_GRID` row; empty when the role has none. */
  scope?: ReactNode;
  role: ReactNode;
  /** Replaces the role badge, e.g. Approve and Decline on an access request. */
  roleCell?: ReactNode;
  /** Badge variant by the role's rank (`ROLE_TONE`). */
  roleTone?: RoleTone;
  kebab?: KebabItem[];
  kebabLabel: string;
}) {
  return (
    <div
      role="row"
      aria-selected={select ? selected : undefined}
      className={cn(
        grid,
        'group/member relative h-11 rounded-xl px-2',
        selected ? 'bg-active' : 'hover:bg-hover',
      )}
    >
      {onOpen ? (
        // The whole row opens the member; checkbox and kebab sit above it.
        <button
          type="button"
          aria-label={openLabel ?? email}
          onClick={onOpen}
          className="focus-visible:ring-ring absolute inset-0 rounded-[inherit] outline-none focus-visible:ring-1"
        />
      ) : null}
      <SelectCell select={select} />
      {/* `pr-3`: the grid has no column gap, so at phone width the tags
          ("You") would touch the role badge in the next column. */}
      <span role="cell" className="flex min-w-0 items-center gap-3 pr-3">
        {avatar}
        <span
          className={cn(
            'min-w-0 truncate text-sm',
            invited ? 'text-muted-foreground' : 'text-foreground',
          )}
        >
          {name}
        </span>
        {tags ? (
          <span className="relative z-10 flex shrink-0 items-center gap-1.5">{tags}</span>
        ) : null}
      </span>
      {hasScopeColumn(grid) ? (
        <span role="cell" className="text-muted-foreground truncate pr-4 text-sm @max-2xl:hidden">
          {scope}
        </span>
      ) : null}
      <span role="cell" title={emailTitle} className="text-muted-foreground truncate pr-4 text-sm @max-2xl:hidden">
        {email}
      </span>
      <span role="cell" className={cn('flex min-w-0', roleCell && 'relative z-10')}>
        {/* The role as a neutral borderless `Badge`, the same recipe as the
            Roles pane's Built-in / Custom tags. */}
        {roleCell ?? (
          <Badge variant={tone} className="max-w-full truncate normal-case">
            {role}
          </Badge>
        )}
      </span>
      <span role="cell" className="relative z-10 flex justify-end">
        {pending ? (
          <Loading className="size-3.5 shrink-0" />
        ) : kebab && kebab.length > 0 ? (
          <MemberKebab items={kebab} label={kebabLabel} />
        ) : null}
      </span>
    </div>
  );
}

/** The row's actions. Hidden until the row is hovered, focused or open. */
function MemberKebab({ items, label }: { items: KebabItem[]; label: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          className="text-muted-foreground hover:text-foreground data-[state=open]:text-foreground opacity-0 group-hover/member:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <DotsThree className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {items.map((item, index) => {
          const node = (
            <DropdownMenuItem
              variant={item.variant}
              disabled={item.disabled}
              onSelect={item.onSelect}
            >
              {item.icon}
              {item.label}
            </DropdownMenuItem>
          );
          return (
            <div key={item.label}>
              {item.separated && index > 0 ? <DropdownMenuSeparator /> : null}
              {/* A disabled item carries its reason as `hint`. */}
              {item.hint && item.disabled ? (
                <Hint side="left" label={item.hint}>
                  <div>{node}</div>
                </Hint>
              ) : (
                node
              )}
            </div>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const SKELETON_NAME_WIDTHS = ['w-28', 'w-36', 'w-24', 'w-32', 'w-40'];
const SKELETON_EMAIL_WIDTHS = ['w-44', 'w-36', 'w-48', 'w-40', 'w-32'];

/**
 * Rows of a People table that has not loaded: the row recipe of
 * `MemberTableRow` (the same grid, `h-11`, an avatar, a name, the second
 * column and a role badge), so the loaded rows paint in place. Rows only: the
 * caller draws them under its `MemberTableHead`, or after loaded rows.
 */
export function MemberTableSkeletonRows({ rows = 3, grid = MEMBER_GRID }: { rows?: number; grid?: string }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden data-slot="member-row-skeleton" className={cn(grid, 'h-11 px-2')}>
          <span />
          <span className="flex min-w-0 items-center gap-3 pr-3">
            <Skeleton className="size-6 shrink-0 rounded-md py-0" />
            <Skeleton className={cn('h-3.5 rounded-md py-0', SKELETON_NAME_WIDTHS[i % SKELETON_NAME_WIDTHS.length])} />
          </span>
          {hasScopeColumn(grid) ? (
            <span className="pr-4 @max-2xl:hidden">
              <Skeleton className="h-3.5 w-16 rounded-md py-0" />
            </span>
          ) : null}
          <span className="pr-4 @max-2xl:hidden">
            <Skeleton className={cn('h-3.5 rounded-md py-0', SKELETON_EMAIL_WIDTHS[i % SKELETON_EMAIL_WIDTHS.length])} />
          </span>
          <span className="flex min-w-0">
            <Skeleton className="h-5 w-16 rounded-md py-0" />
          </span>
          <span />
        </div>
      ))}
    </>
  );
}

/** A People table that has not loaded: its head and skeleton rows, on the table's own edge. */
export function MemberTableSkeleton({
  rows = 3,
  grid = MEMBER_GRID,
  nameHeader,
  emailHeader,
  roleHeader,
}: {
  rows?: number;
  grid?: string;
  nameHeader?: ReactNode;
  emailHeader?: ReactNode;
  roleHeader?: ReactNode;
}) {
  return (
    // `-ml-9`: the (empty) select gutter hangs outside the content edge, as in the loaded table.
    <div aria-busy className="-ml-2 sm:-ml-9">
      <MemberTableHead grid={grid} nameHeader={nameHeader} emailHeader={emailHeader} roleHeader={roleHeader} />
      <MemberTableSkeletonRows rows={rows} grid={grid} />
    </div>
  );
}
