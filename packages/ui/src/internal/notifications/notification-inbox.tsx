'use client';

/**
 * The Inbox (KRTX-1742): what happened to the person's work in every
 * workspace, as a page. It is person-level: the workspace menu's Inbox row and
 * `AccountTopBar` open it (KRTX-4799 moved it out of the workspace Inbox page,
 * which holds only Review).
 *
 * One line is one session, with what it made on the right (`inbox-row.tsx`).
 * A click opens its subject and marks it read. One menu filters, sorts and
 * groups the list; the rules are `@kortix/shared/notification-inbox`, the
 * mobile app's too. When this browser shows no notifications yet, the page
 * offers to turn them on.
 *
 * `NotificationInboxView` is the props-only half: tests render it alone.
 */

import type { InboxNotification } from '@kortix/sdk';
import { useNotificationInbox, useNotificationPages } from '@kortix/sdk/react';
import {
  groupInboxItems,
  type InboxFilters,
  inboxFilterCount,
  inboxFilterOptions,
  type InboxGrouping,
  type InboxItem,
  inboxItems,
  type InboxOrder,
  matchesInboxFilters,
  MAX_AUTO_INBOX_PAGES,
  mergeInboxRows,
  needsOlderInboxPage,
  sortInboxItems,
} from '@kortix/shared/notification-inbox';
import { BellIcon, ChecksIcon, GearSixIcon, XIcon } from '@phosphor-icons/react';
import { type ComponentType, lazy, type ReactNode, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useTranslations } from '../../i18n';
import { Alert as BannerAlert, AlertActions as BannerAlertActions, AlertMedia as BannerAlertMedia, AlertTitle as BannerAlertTitle } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import { CountBadge } from '../../primitives/count-badge';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink, useUiRouter, useUiViewerId } from '../../providers/ui-provider';
import { ProjectPageHeader } from '../layout/project-page-header';
import { isNotificationSupported } from '../lib/web-notifications';
import type { FileOverPageItem } from '../stores/file-over-page-store';
import { useSettingsPanelStore } from '../stores/settings-panel-store';
import { useWebNotificationStore } from '../stores/web-notification-store';
import { InboxFilterMenu } from './inbox-filter-menu';
import { type InboxOutcome, type InboxRowProps, InboxSessionRow, outcomeHref } from './inbox-row';
import { clearInboxFilters, setInboxFilters, useInboxViewStore } from './inbox-view-store';
import { webPushSupported } from './web-push';

const FileOverPage = lazy(() => import('../../workspace/file-over-page').then((m) => ({ default: m.FileOverPage })));

/** Where "Notification settings" goes: a page (outside a project) or the Settings overlay (inside one). */
export type InboxSettingsTarget = { href: string } | { onOpen: () => void };

export interface NotificationInboxViewProps {
  /** Every loaded row, newest first. */
  rows: readonly InboxNotification[];
  state: 'loading' | 'error' | 'ready';
  unreadCount: number;
  filters: InboxFilters;
  order: InboxOrder;
  group: InboxGrouping;
  onFilters: (next: Partial<InboxFilters>) => void;
  onOrder: (next: InboxOrder) => void;
  onGroup: (next: InboxGrouping) => void;
  onClearFilters: () => void;
  /** Rows older than the loaded ones: none, more to read, or on their way. */
  older: 'none' | 'more' | 'loading';
  onOlder: () => void;
  /** The offer to turn browser notifications on; null hides it. */
  prompt: string | null;
  settings: InboxSettingsTarget;
  /**
   * The row above the page (the account pages' top bar). Then the title is
   * the column's heading. Absent: the project page header.
   */
  header?: ReactNode;
  /** One line of the list. */
  Row?: ComponentType<InboxRowProps>;
  onOpenItem: (item: InboxItem<InboxNotification>) => void;
  onOpenOutcome: (item: InboxItem<InboxNotification>, outcome: InboxOutcome) => void;
  onMarkAllRead: () => void;
  onRetry: () => void;
  onTurnOn: () => void;
  onDismissPrompt: () => void;
}

/** Props only: the title with its three controls, the offer, and the grouped list. */
export function NotificationInboxView({
  rows,
  state,
  unreadCount,
  filters,
  order,
  group,
  onFilters,
  onOrder,
  onGroup,
  onClearFilters,
  older,
  onOlder,
  prompt,
  settings,
  header,
  Row = InboxSessionRow,
  onOpenItem,
  onOpenOutcome,
  onMarkAllRead,
  onRetry,
  onTurnOn,
  onDismissPrompt,
}: NotificationInboxViewProps) {
  const t = useTranslations('notifications');
  const items = useMemo(() => inboxItems(rows), [rows]);
  const options = useMemo(() => inboxFilterOptions(items), [items]);
  const groups = groupInboxItems(sortInboxItems(items.filter((item) => matchesInboxFilters(item, filters)), order), group);
  const filtered = inboxFilterCount(filters) > 0;

  const controls = (
    <div className="flex shrink-0 items-center gap-0.5">
      {unreadCount > 0 ? (
        <Hint label={t('inbox.markAllRead')} side="bottom">
          <Button variant="ghost" size="icon-sm" aria-label={t('inbox.markAllRead')} onClick={onMarkAllRead} className="text-muted-foreground hover:text-foreground">
            <ChecksIcon />
          </Button>
        </Hint>
      ) : null}
      <InboxFilterMenu {...{ options, filters, order, group, onFilters, onOrder, onGroup }} onClear={onClearFilters} />
      <Hint label={t('inbox.settings')} side="bottom">
        {'href' in settings ? (
          <Button asChild variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground">
            <UiLink href={settings.href} aria-label={t('inbox.settings')}>
              <GearSixIcon />
            </UiLink>
          </Button>
        ) : (
          <Button variant="ghost" size="icon-sm" aria-label={t('inbox.settings')} onClick={settings.onOpen} className="text-muted-foreground hover:text-foreground">
            <GearSixIcon />
          </Button>
        )}
      </Hint>
    </div>
  );

  return (
    // `h-svh`: nothing above this box has a definite height (as the Review page).
    <div className="flex h-svh min-h-0 flex-col overflow-hidden">
      {header ?? <ProjectPageHeader title={t('inbox.title')} />}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-1 py-6 pb-20 sm:px-4 md:px-8">
          <div className="flex min-h-8 items-center justify-between gap-2 px-3">
            {header ? <h1 className="text-foreground text-xl font-medium">{t('inbox.title')}</h1> : <span />}
            {controls}
          </div>
          {prompt ? (
            <BannerAlert variant="default">
              <BannerAlertMedia>
                <BellIcon />
              </BannerAlertMedia>
              <BannerAlertTitle>{prompt}</BannerAlertTitle>
              <BannerAlertActions>
                <ButtonGroup>
                  <Button variant="secondary" onClick={onTurnOn}>
                    {t('inbox.turnOn')}
                  </Button>
                  <Hint label={t('inbox.dismiss')} side="top">
                    <Button variant="secondary" size="icon" aria-label={t('inbox.dismiss')} onClick={onDismissPrompt}>
                      <XIcon />
                    </Button>
                  </Hint>
                </ButtonGroup>
              </BannerAlertActions>
            </BannerAlert>
          ) : null}
          {state === 'loading' ? (
            <InboxSkeleton />
          ) : state === 'error' ? (
            <ErrorState
              size="sm"
              title={t('inbox.loadError')}
              action={
                <Button variant="outline" onClick={onRetry}>
                  {t('inbox.retry')}
                </Button>
              }
            />
          ) : groups.length > 0 ? (
            groups.map(({ key, name, items: held }) => {
              const heading = key === 'needs_you' || key === 'updates' ? t(`inbox.filter.statusOption.${key}`) : name;
              return (
                <section key={key} aria-label={heading ?? t('inbox.title')}>
                  {heading ? (
                    <h2 className="text-muted-foreground flex items-center gap-1.5 px-3 pb-1 text-xs">
                      {heading}
                      <CountBadge count={held.length} tone={key === 'needs_you' ? 'waiting' : 'neutral'} />
                    </h2>
                  ) : null}
                  <ul>
                    {held.map((item) => (
                      <Row key={item.key} item={item} onOpen={() => onOpenItem(item)} onOpenOutcome={(outcome) => onOpenOutcome(item, outcome)} />
                    ))}
                  </ul>
                </section>
              );
            })
          ) : older === 'loading' ? (
            // No match yet, and older rows are still on their way: not empty.
            <InboxSkeleton />
          ) : filtered ? (
            <EmptyState
              size="sm"
              media={<EmptyArt icon={BellIcon} />}
              title={t('inbox.noMatch')}
              description={t('inbox.noMatchDescription')}
              action={
                <Button variant="outline" onClick={onClearFilters}>
                  {t('inbox.clearFilters')}
                </Button>
              }
            />
          ) : (
            <EmptyState size="sm" media={<EmptyArt icon={BellIcon} />} title={t('inbox.empty')} description={t('inbox.emptyDescription')} />
          )}
          {state === 'ready' && older !== 'none' && (groups.length > 0 || older === 'more') ? (
            <div className="flex h-8 items-center justify-center">
              {older === 'loading' ? (
                <Loading className="size-4" />
              ) : (
                <Button variant="ghost" onClick={onOlder}>
                  {t('inbox.showOlder')}
                </Button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function InboxSkeleton() {
  return (
    <div>
      {['w-1/2', 'w-2/3', 'w-2/5'].map((width) => (
        <div key={width} className="flex items-center gap-3 px-3 py-3">
          <Skeleton className="size-8 shrink-0 self-start rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className={`h-4 ${width}`} />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-10 w-18 shrink-0 rounded-md sm:h-16 sm:w-28" />
        </div>
      ))}
    </div>
  );
}

/** Every loaded row, newest first: the live page over the older ones, each id once. */
function useInboxRows(userId: string | undefined) {
  const live = useNotificationInbox({ userId });
  const pages = useNotificationPages({ userId });
  const rows = useMemo(() => mergeInboxRows(live.data?.notifications, pages.data?.pages), [live.data, pages.data]);
  return { live, pages, rows };
}

const subscribeNoop = () => () => {};

/**
 * The Inbox page. Its newest rows are the ones `NotificationHost` polls (one
 * cache entry, so the sidebar count and the page agree). Renders nothing while
 * signed out. `settingsHref`: the Settings page outside a project
 * (`/settings/…`); without it, "Notification settings" opens the project's
 * Settings overlay. `header` sits above the page (the account pages' top bar).
 */
export function NotificationInbox({ settingsHref, header }: { settingsHref?: string; header?: ReactNode }) {
  const t = useTranslations('notifications');
  const router = useUiRouter();
  const viewerId = useUiViewerId();
  const { live: inbox, pages, rows } = useInboxRows(viewerId);
  const view = useInboxViewStore();
  const [shown, setShown] = useState<FileOverPageItem | null>(null);
  const notificationsOn = useWebNotificationStore((s) => s.preferences.enabled);
  const permission = useWebNotificationStore((s) => s.permission);
  const promptDismissed = useWebNotificationStore((s) => s.promptDismissed);
  const requestPermission = useWebNotificationStore((s) => s.requestPermission);
  const setPreference = useWebNotificationStore((s) => s.setPreference);
  const dismissPrompt = useWebNotificationStore((s) => s.dismissPrompt);
  const notificationSupported = useSyncExternalStore(subscribeNoop, isNotificationSupported, () => false);
  const pushSupported = useSyncExternalStore(subscribeNoop, webPushSupported, () => false);

  const { filters, order, group } = view;
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = pages;
  // A filter over the first page alone would hide matches: read on until the list can be trusted.
  const wantsOlder =
    hasNextPage &&
    !isFetchNextPageError &&
    (pages.data?.pages.length ?? 0) < MAX_AUTO_INBOX_PAGES &&
    needsOlderInboxPage({
      oldest: rows.at(-1),
      matches: inboxItems(rows).filter((item) => matchesInboxFilters(item, filters)).length,
      filters,
      order,
    });
  useEffect(() => {
    if (wantsOlder && !isFetching) void fetchNextPage();
  }, [wantsOlder, isFetching, fetchNextPage]);

  if (!viewerId) return null;

  // A fresh profile enables notifications before OS permission is granted.
  const offerTurnOn =
    notificationSupported &&
    (!notificationsOn || permission === 'default') &&
    permission !== 'denied' &&
    !promptDismissed;

  const markItemRead = (item: InboxItem<InboxNotification>) => {
    const unread = item.rows.filter((row) => !row.read).map((row) => row.id);
    if (unread.length > 0) inbox.markRead(unread).catch(() => {});
  };

  return (
    <>
      <NotificationInboxView
        rows={rows}
        state={inbox.data ? 'ready' : inbox.isError ? 'error' : 'loading'}
        unreadCount={inbox.unreadCount}
        filters={filters}
        order={order}
        group={group}
        onFilters={setInboxFilters}
        onOrder={(next) => useInboxViewStore.setState({ order: next })}
        onGroup={(next) => useInboxViewStore.setState({ group: next })}
        onClearFilters={clearInboxFilters}
        older={wantsOlder || pages.isFetchingNextPage ? 'loading' : hasNextPage ? 'more' : 'none'}
        onOlder={() => void fetchNextPage()}
        prompt={offerTurnOn ? (pushSupported ? t('inbox.promptPush') : t('inbox.promptBackground')) : null}
        settings={
          settingsHref
            ? { href: settingsHref }
            : { onOpen: () => useSettingsPanelStore.getState().openSettings('sessions') }
        }
        header={header}
        onOpenItem={markItemRead}
        onOpenOutcome={(item, outcome) => {
          const sessionId = item.lead.session_id;
          if (!sessionId) return;
          markItemRead(item);
          const url = outcomeHref(outcome);
          setShown({ target: { kind: 'artifact', url }, from: { projectId: outcome.project_id, sessionId }, toPanel: () => router.push(url) });
        }}
        onMarkAllRead={() => {
          inbox.markAllRead().catch(() => {});
        }}
        onRetry={() => void inbox.refetch()}
        // From the click itself: the browser asks for permission only
        // inside a user gesture.
        onTurnOn={async () => {
          if ((await requestPermission()) === 'granted') setPreference('enabled', true);
        }}
        onDismissPrompt={dismissPrompt}
      />
      {shown ? (
        <Suspense fallback={null}>
          <FileOverPage item={shown} onClose={() => setShown(null)} />
        </Suspense>
      ) : null}
    </>
  );
}
