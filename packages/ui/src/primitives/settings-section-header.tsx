'use client';

import { cn } from '../lib/utils';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';

/**
 * The one section header used across the Settings panel: title on the left,
 * optional description under it, one action on the right. Destructive rows use
 * this same component with a destructive-variant button in `action` — there is
 * no separate danger-zone header.
 */
export function SettingsSectionHeader({
  title,
  description,
  action,
  className,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4',
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1 text-base">
        <h2 className="font-regular text-foreground-strong text-base text-balance lg:text-xl">
          {title}
        </h2>
        {description ? (
          <p className="font-regular text-foreground-weak max-w-[410px] text-sm text-pretty">
            {description}
          </p>
        ) : null}
      </div>
      {action ? (
        <div className="flex w-full min-w-0 items-center gap-4 sm:w-auto sm:justify-end">
          {action}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The title of the Workspace settings page on screen: its rail row's label.
 * `ProjectAdminDashboard` provides it around the open section, so every pane
 * that draws a page header (`SettingsPageHeader`, `SettingsTabHeader`,
 * `CapabilityPageShell`, the account panes) shows the word the person clicked:
 * "Git", not "Git repo"; "Sandbox", not "Sandbox templates". `null` outside
 * Workspace settings, where each pane keeps its own title.
 */
const SettingsPageTitleContext = createContext<string | null>(null);
export const SettingsPageTitleProvider = SettingsPageTitleContext.Provider;
export function useSettingsPageTitle(): string | null {
  return useContext(SettingsPageTitleContext);
}

/**
 * The tab strip of a settings page that merges several sections
 * (People = Members · Groups · Roles). The dashboard
 * provides it; the pane's own page header draws it under its title, so the
 * strip sits in the pane's column whatever its width. Only the first header
 * of a pane draws it (a pane may stack two). `null` everywhere else.
 */
interface SettingsPageTabsValue {
  node: ReactNode;
  owner: string | null;
  claim: (id: string) => void;
  release: (id: string) => void;
}
const SettingsPageTabsContext = createContext<SettingsPageTabsValue | null>(null);
export const SettingsPageTabsProvider = SettingsPageTabsContext.Provider;

/** The provider's value for `node`: `owner` is the header that draws it, null while none mounted. */
export function useSettingsPageTabsValue(node: ReactNode): SettingsPageTabsValue {
  const [claims, setClaims] = useState<string[]>([]);
  const claim = useCallback((id: string) => setClaims((list) => (list.includes(id) ? list : [...list, id])), []);
  const release = useCallback((id: string) => setClaims((list) => list.filter((entry) => entry !== id)), []);
  const owner = claims[0] ?? null;
  return useMemo(() => ({ node, owner, claim, release }), [node, owner, claim, release]);
}

/** The tab strip this header draws: the page's tabs when it is the pane's first header, else null. */
export function useSettingsPageTabs(): ReactNode {
  const context = useContext(SettingsPageTabsContext);
  const id = useId();
  const claim = context?.claim;
  const release = context?.release;
  // Before paint, so the dashboard's fallback strip never shows beside this one.
  useLayoutEffect(() => {
    if (!claim || !release) return;
    claim(id);
    return () => release(id);
  }, [claim, release, id]);
  return context && context.node && context.owner === id ? context.node : null;
}

/**
 * Every Workspace settings page's column: one gutter and one top offset. A
 * page sets only its own max width on the column's child (`max-w-2xl` a form,
 * `max-w-5xl` a library, none a table); `[&>*]:mx-auto` centers that child in
 * the pane. The text stays left aligned.
 */
export const SETTINGS_PAGE_COLUMN_CLASS = 'w-full px-4 pt-12 pb-20 sm:px-12 [&>*]:mx-auto';

/**
 * The one column width of the settings page: every pane,
 * form, list or table, at General's width, so the title, its tabs and the
 * content share one left edge on every page.
 */
export const SETTINGS_PAGE_ONE_COLUMN = 'max-w-2xl';

/**
 * The wide column of the settings page: a page that is a wide table
 * (People, Audit log, Billing, `wide` in `SETTINGS_PAGES`). The title,
 * its tabs and the content still share one left edge on that page.
 */
export const SETTINGS_PAGE_WIDE_COLUMN = 'max-w-5xl';

/**
 * The max-width class every pane of the settings page uses instead of its
 * own (`SETTINGS_PAGE_ONE_COLUMN`). `ProjectAdminDashboard` provides it under
 * workspace settings; a pane that sets a width (`CapabilityPageShell`, the
 * account panes) reads it first. `null` everywhere else: each pane keeps its
 * own width.
 */
const SettingsPageColumnContext = createContext<string | null>(null);
export const SettingsPageColumnProvider = SettingsPageColumnContext.Provider;
export function useSettingsPageColumn(): string | null {
  return useContext(SettingsPageColumnContext);
}

/**
 * The one page-title rung of Workspace settings: the brand's section page
 * title (`typography.md`, Roles). `text-2xl` is the detail-view rung.
 */
export const SETTINGS_PAGE_TITLE_CLASS = 'text-foreground text-xl font-medium text-balance';

/**
 * The page header of a Workspace settings section: the `<h1>`, one line of
 * description under it, and the page's actions on the right. Inside Workspace
 * settings the title is the rail row's label (`SettingsPageTitleProvider`),
 * whatever the pane passes.
 */
export function SettingsPageHeader({
  title,
  titleAccessory,
  description,
  action,
  actionInTabs = false,
  className,
}: {
  title: ReactNode;
  /** Right after the title: an info button. */
  titleAccessory?: ReactNode;
  description?: ReactNode;
  /** The page's controls (search, a primary button), one group on the right. */
  action?: ReactNode;
  /** On a page with tabs: the actions sit on the tab strip's row, on its right. */
  actionInTabs?: boolean;
  className?: string;
}) {
  const navTitle = useSettingsPageTitle();
  const tabs = useSettingsPageTabs();
  const header = (
    <header
      className={cn(
        'flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4',
        tabs ? null : className,
      )}
    >
      <div className="min-w-0 space-y-1">
        {/* `min-h-9`: the title row is as tall as the default controls on the
            right, so the title, its info icon and the actions share one
            centre line instead of the title riding high. */}
        <div className="flex min-h-9 min-w-0 items-center gap-1.5">
          <h1 className={SETTINGS_PAGE_TITLE_CLASS}>{navTitle ?? title}</h1>
          {titleAccessory}
        </div>
        {description ? (
          <p className="text-muted-foreground max-w-xl text-sm text-pretty">{description}</p>
        ) : null}
      </div>
      {action ? <div className="flex min-w-0 shrink-0 items-center gap-2">{action}</div> : null}
    </header>
  );
  if (!tabs) return header;
  // A page with tabs: the title, then the strip, then the
  // tab's own line and actions. Each tab has its own subtitle (or none), so
  // the subtitle sits under the strip: the strip never moves between tabs.
  const rowAction = actionInTabs ? action : null;
  const belowAction = actionInTabs ? null : action;
  const below = description || titleAccessory || belowAction;
  return (
    <div className={cn('flex min-w-0 flex-col gap-4', className)}>
      {/* The actions end the title's row on a phone, where the strip needs the
          whole width, and the strip's row from `sm`. */}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-4">
        <header className="flex min-h-9 min-w-0 items-center sm:col-span-2">
          <h1 className={SETTINGS_PAGE_TITLE_CLASS}>{navTitle ?? title}</h1>
        </header>
        <div className={cn('min-w-0 max-sm:order-1 max-sm:col-span-2', rowAction ? null : 'col-span-2')}>{tabs}</div>
        {rowAction ? <div className="flex min-w-0 shrink-0 items-center gap-2">{rowAction}</div> : null}
      </div>
      {below ? (
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="flex min-w-0 items-center gap-1.5">
            {description ? <p className="text-muted-foreground max-w-xl text-sm text-pretty">{description}</p> : null}
            {titleAccessory}
          </div>
          {belowAction ? <div className="flex min-w-0 shrink-0 items-center gap-2">{belowAction}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
