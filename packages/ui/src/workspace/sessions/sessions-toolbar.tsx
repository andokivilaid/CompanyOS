'use client';

import type { RefObject } from 'react';
import { newSessionHref } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import type { SessionsTab } from './sessions-url-state';
import { SessionFilterMenu } from '../sidebar/session-filter-menu';
import type { ProjectSession } from '@kortix/sdk';
import {
  FunnelSimpleIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { UiLink as Link } from '../../providers/ui-provider';

export interface ActiveSessionFilterChip {
  key: string;
  category: string;
  label: string;
  onRemove: () => void;
}

export function SessionsToolbar({
  projectId,
  sessions,
  reviewCountBySession,
  search,
  onSearchChange,
  searchInputRef,
  activeFilters: facets = [],
  scope,
  onScopeChange,
  onClearAllFilters,
  onNewSession,
  creatingSession,
  showNewSession = true,
}: {
  projectId: string;
  sessions: ProjectSession[];
  reviewCountBySession: Record<string, number>;
  search: string;
  onSearchChange: (search: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  activeFilters?: readonly ActiveSessionFilterChip[];
  onClearAllFilters?: () => void;
  /**
   * Click-time side effects for "New". The control is an anchor to the project
   * composer, so the navigation itself is not this handler's job.
   */
  onNewSession?: () => void;
  creatingSession: boolean;
  /** False under `chat`: work starts from a channel's composer. */
  showNewSession?: boolean;
  scope: SessionsTab;
  onScopeChange: (scope: SessionsTab) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSessions = useTranslations('workspaceSessions');
  const startedBy = useTranslations('sidebar.startedBy');
  const archived = useTranslations('sidebar.pinArchive');
  const deleted = useTranslations('sidebar.recentlyDeleted');
  const labels = {
    all: startedBy('all'),
    me: startedBy('me'),
    others: startedBy('others'),
    automated: startedBy('automated'),
    archived: archived('view'),
    deleted: deleted('view'),
  };
  const activeFilters = scope === 'all' ? facets : [
    {
      key: 'scope',
      category: scope === 'archived' || scope === 'deleted'
        ? tI18nComplete.raw('text6fa3cbf451b2')
        : startedBy('label'),
      label: labels[scope],
      onRemove: () => onScopeChange('all'),
    },
    ...facets,
  ];
  const activeCount = activeFilters.length;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <InputGroupSearch className="min-w-0 flex-1 @max-sm/sessions:basis-full @lg/sessions:max-w-80">
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            ref={searchInputRef}
            className="pr-9 pointer-fine:text-sm"
            size="sm"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                if (search) onSearchChange('');
                else event.currentTarget.blur();
              }
            }}
            placeholder={tSessions('searchById')}
            aria-label={tI18nComplete.raw('text8cb650539ec8')}
          />
          {search ? (
            <InputGroupSearchClear
              className="opacity-100"
              onClick={() => {
                onSearchChange('');
                searchInputRef?.current?.focus();
              }}
            />
          ) : null}
        </InputGroupSearch>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              aria-label={tI18nComplete.raw('text6c03b504d991')}
              aria-description={activeCount > 0 ? `${tI18nComplete.raw('text638e249f4a15')}: ${activeCount}` : undefined}
              className="relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2 transition-[scale] duration-normal active:scale-[0.96]"
            >
              <span className="relative inline-flex" aria-hidden>
                <FunnelSimpleIcon />
                {activeCount > 0 && (
                  <span className="bg-kortix-blue ring-background absolute -end-0.5 -top-0.5 size-1.5 rounded-full ring-1" />
                )}
              </span>
              {tI18nComplete.raw('text638e249f4a15')}
            </Button>
          </DropdownMenuTrigger>
          <SessionFilterMenu
            projectId={projectId}
            sessions={sessions}
            reviewCountBySession={reviewCountBySession}
            align="start"
            side="bottom"
            scope={{ value: scope, label: startedBy('label'), labels, onChange: onScopeChange, onReset: onClearAllFilters }}
            surface="page"
          />
        </DropdownMenu>

        {!showNewSession ? null : (
          <div className="ml-auto flex shrink-0 items-center">
            {creatingSession ? (
              <Button
                type="button"
                variant="secondary"
                className="relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2 transition-[scale] duration-normal active:scale-[0.96]"
                disabled
                aria-busy
              >
                <Loading />
                {tI18nComplete.raw('text18fdd549b2ed')}
              </Button>
            ) : (
              <Button
                asChild
                variant="secondary"
                className="relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2 transition-[scale] duration-normal active:scale-[0.96]"
              >
                <Link href={newSessionHref(projectId)} prefetch onClick={onNewSession}>
                  <PlusIcon />
                  {tI18nComplete.raw('text18fdd549b2ed')}
                </Link>
              </Button>
            )}
          </div>
        )}
      </div>

      {activeCount > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={tSessions('activeFilters')}>
          {activeFilters.map((chip) => (
            <span
              key={chip.key}
              className="border-border bg-secondary/60 text-foreground inline-flex h-6 items-center gap-1 rounded-md border px-2 text-xs"
            >
              <span className="text-muted-foreground">{chip.category}:</span>
              <span className="max-w-36 truncate font-medium">{chip.label}</span>
              <button
                type="button"
                aria-label={tSessions('removeFilter', { category: chip.category, label: chip.label })}
                onClick={chip.onRemove}
                className="text-muted-foreground hover:text-foreground -mr-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm transition-colors duration-fast"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
          {onClearAllFilters && activeCount > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={onClearAllFilters}
            >
              {tSessions('clearAll')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
