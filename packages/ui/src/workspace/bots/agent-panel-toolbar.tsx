'use client';

import { FunnelSimpleIcon, MagnifyingGlassIcon, PushPinIcon, PushPinSlashIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { InputGroupSearch, InputGroupSearchClear, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { useAgentPanel, usePanelView, type PanelScope } from './agent-panel-context';
import type { Pinnable } from './agent-pins';
import type { PanelSection } from './bot-panel-tabs';

/** The one inset every section's toolbar and list share: a toolbar control starts where a row's hover fill starts. */
export const PANEL_TOOLBAR = 'flex shrink-0 items-center gap-2 px-3 py-2.5';

/** Whose things a section lists: this Agent's, or every Agent's. */
export function ScopeToggle({
  section,
  value,
  onChange,
}: {
  section: PanelSection;
  /** A section that also picks single Agents: `some` marks neither choice. */
  value?: PanelScope | 'some';
  onChange?: (scope: PanelScope) => void;
}) {
  const t = useTranslations('botPage.panel');
  const view = usePanelView(section);
  return (
    <Tabs value={value ?? view.scope} onValueChange={(next) => (onChange ? onChange(next as PanelScope) : view.set({ scope: next as PanelScope }))}>
      <TabsList type="secondary" size="sm" aria-label={t('scope.label')}>
        <TabsTrigger value="agent">{t('scope.agent')}</TabsTrigger>
        <TabsTrigger value="all">{t('scope.all')}</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

/**
 * The row over a section's list: search, whose things to show, a filter and the section's own
 * action. It stays while the list under it scrolls or loads.
 */
export function PanelToolbar({
  section,
  search,
  scope = true,
  filter,
  children,
}: {
  section: PanelSection;
  /** The search field's words, or the section's own field. */
  search?: ReactNode;
  /** `false`: none. A node: the section's own toggle. */
  scope?: ReactNode;
  /** `options` without the "everything" one, which `all` names. */
  filter?: { label: string; all: string; options: readonly { id: string; label: string }[] };
  /** The section's own action, last. */
  children?: ReactNode;
}) {
  const view = usePanelView(section);
  const tWhy = useTranslations('fileActions.why');
  return (
    <div className={cn(PANEL_TOOLBAR, 'flex-wrap')}>
      {typeof search !== 'string' ? (
        search ? <div className="min-w-36 flex-1">{search}</div> : null
      ) : search ? (
        <InputGroupSearch className="min-w-36 flex-1">
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            type="text"
            size="sm"
            autoComplete="off"
            placeholder={search}
            aria-label={search}
            value={view.query}
            onChange={(event) => view.set({ query: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !view.query) return;
              event.preventDefault();
              view.set({ query: '' });
            }}
          />
          {view.query ? <InputGroupSearchClear onClick={() => view.set({ query: '' })} /> : null}
        </InputGroupSearch>
      ) : null}
      {scope === true ? <ScopeToggle section={section} /> : scope}
      {filter || children ? (
        <div className={cn('flex items-center gap-1', !search && 'ml-auto')}>
          {filter && filter.options.length === 0 ? (
            <Hint side="bottom" label={filter.label} disabledReason={tWhy('nothingToFilter')}>
              <Button variant="ghost" size="icon" aria-label={filter.label} className="text-muted-foreground">
                <FunnelSimpleIcon />
              </Button>
            </Hint>
          ) : filter ? (
            <DropdownMenu>
              <Hint side="bottom" label={filter.label}>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={filter.label} className={cn('text-muted-foreground hover:text-foreground', view.filter !== 'all' && 'bg-active text-foreground')}>
                    <FunnelSimpleIcon />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent align="end">
                <DropdownMenuRadioGroup value={view.filter} onValueChange={(next) => view.set({ filter: next })}>
                  {[{ id: 'all', label: filter.all }, ...filter.options].map((option) => (
                    <DropdownMenuRadioItem key={option.id} value={option.id}>
                      {option.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** One group of a section's rows under its name and count: a click folds it. */
export function PanelGroup({ label, count, open, onOpenChange, children }: { label: string; count: number; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  return (
    <Disclosure open={open} onOpenChange={onOpenChange}>
      <div role="heading" aria-level={3}>
        <DisclosureTrigger>
          <div className="hover:bg-hover focus-visible:ring-ring flex h-8 cursor-pointer items-center rounded-lg px-3 transition-colors duration-fast outline-none focus-visible:ring-2 focus-visible:ring-inset">
            <InlineMeta>
              <span>{label}</span>
              <span className="tabular-nums">{count}</span>
            </InlineMeta>
          </div>
        </DisclosureTrigger>
      </div>
      <DisclosureContent>
        <ul>{children}</ul>
      </DisclosureContent>
    </Disclosure>
  );
}

/** A list with nothing in it: one line, and the way out when a search, a filter or the scope hides things. */
export function PanelListEmpty({
  section,
  narrowed,
  onClear,
  children,
}: {
  section: PanelSection;
  /** A filter of the section's own hides something; `onClear` takes it off. */
  narrowed?: boolean;
  onClear?: () => void;
  /** What to say when nothing is hidden. */
  children: ReactNode;
}) {
  const t = useTranslations('botPage.panel');
  const view = usePanelView(section);
  const hides = view.narrowed || !!narrowed;
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
      <p className="text-muted-foreground text-sm text-pretty">{hides ? t('noMatch') : children}</p>
      {hides ? (
        <Button
          variant="outline"
          onClick={() => {
            view.clear();
            onClear?.();
          }}
        >
          {t('clearSearch')}
        </Button>
      ) : view.scope === 'agent' ? (
        <Button variant="outline" onClick={() => view.set({ scope: 'all' })}>
          {t('showAll')}
        </Button>
      ) : null}
    </div>
  );
}

export function PanelListFailed({ title, onRetry }: { title: string; onRetry: () => void }) {
  const t = useTranslations('botPage');
  return (
    <ErrorState
      size="sm"
      className="py-12"
      title={title}
      action={
        <Button variant="outline" onClick={onRetry}>
          {t('tryAgain')}
        </Button>
      }
    />
  );
}

/** Keeps `target` in the Agent's header, or takes it out. Nothing for a viewer who may not change the Agent. */
export function PinButton({ target, className }: { target: Pinnable; className?: string }) {
  const t = useTranslations('botPage.panel');
  const { pins } = useAgentPanel();
  if (!pins.canEdit) return null;
  const pinned = pins.find(target);
  const label = t(pinned ? 'unpin' : 'pin', { name: target.label });
  const Glyph = pinned ? PushPinSlashIcon : PushPinIcon;
  return (
    <Hint side="bottom" label={label}>
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        aria-pressed={!!pinned}
        className={cn('text-muted-foreground hover:text-foreground shrink-0', className)}
        onClick={() => (pinned ? pins.remove(pinned) : pins.add(target))}
      >
        <Glyph />
      </Button>
    </Hint>
  );
}
