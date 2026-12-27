'use client';

import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import { useSyncExternalStore, type ReactNode, type Ref } from 'react';

import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { useTranslations } from '../../i18n';
import { cn } from '../lib/utils';
import type { NavigationWindow } from './desktop-back-button';

type Direction = 'back' | 'forward';

/** `window.navigation` with the two flags and the event this control reads. */
type HistoryNavigation = EventTarget & { canGoBack?: boolean; canGoForward?: boolean };

/**
 * A history of the caller's own, in place of the window's. Settings is a
 * modal whose tabs are not in the URL: its Back and Forward step through the
 * tabs the person opened, not the page behind it.
 */
export type DesktopHistory = {
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
};

function historyNavigation(): HistoryNavigation | undefined {
  return (window as Window & { navigation?: HistoryNavigation }).navigation;
}

function subscribe(listener: () => void) {
  const navigation = historyNavigation();
  navigation?.addEventListener('currententrychange', listener);
  return () => navigation?.removeEventListener('currententrychange', listener);
}

/**
 * One window history step. The desktop shell's own step first: it skips
 * entries its navigation gate keeps out of the window (see `goBack`).
 * Elsewhere the browser's history.
 */
function step(direction: Direction) {
  const shellNavigate = (window as Window & NavigationWindow).kortixDesktop?.navigate;
  if (shellNavigate) {
    void shellNavigate(direction);
    return;
  }
  if (direction === 'back') window.history.back();
  else window.history.forward();
}

/** One square box in the title-bar band: the band's control size, no drag. */
const BAND_CONTROL =
  'text-muted-foreground hover:text-foreground size-[var(--kx-titlebar-control-size,28px)] shrink-0 p-0 disabled:opacity-40 [-webkit-app-region:no-drag] [app-region:no-drag]';

/**
 * Back and Forward, for the desktop title-bar band beside the sidebar toggle.
 * The desktop shell has no browser toolbar, so these are the pointer path to
 * the Go menu's ⌘[ and ⌘]. Each button is disabled while its direction has no
 * entry. Chromium's Navigation API answers that; without it both stay enabled.
 * `history` replaces the window's history (see `DesktopHistory`).
 */
export function DesktopHistoryControls({
  className,
  history,
}: {
  className?: string;
  history?: DesktopHistory;
}) {
  const t = useTranslations('common');
  const windowCanGoBack = useSyncExternalStore(
    subscribe,
    () => historyNavigation()?.canGoBack ?? true,
    () => false,
  );
  const windowCanGoForward = useSyncExternalStore(
    subscribe,
    () => historyNavigation()?.canGoForward ?? true,
    () => false,
  );
  const canGoBack = history ? history.canGoBack : windowCanGoBack;
  const canGoForward = history ? history.canGoForward : windowCanGoForward;
  return (
    <div className={cn('flex shrink-0 items-center gap-0.5', className)}>
      <Hint side="bottom" label={t('back')}>
        <Button
          type="button"
          variant="ghost"
          aria-label={t('back')}
          disabled={!canGoBack}
          onClick={history ? history.onBack : () => step('back')}
          className={BAND_CONTROL}
        >
          <CaretLeftIcon className="cn-rtl-flip size-4" />
        </Button>
      </Hint>
      <Hint side="bottom" label={t('forward')}>
        <Button
          type="button"
          variant="ghost"
          aria-label={t('forward')}
          disabled={!canGoForward}
          onClick={history ? history.onForward : () => step('forward')}
          className={BAND_CONTROL}
        >
          <CaretRightIcon className="cn-rtl-flip size-4" />
        </Button>
      </Hint>
    </div>
  );
}

/**
 * The window's toolbar in the desktop title-bar band: the sidebar toggle, then
 * Back and Forward. The project sidebar draws it at its right edge; Settings
 * draws it at its column's right edge, and after the window controls while
 * its column is hidden.
 */
export function DesktopWindowNav({
  toggleLabel,
  toggleHint,
  onToggle,
  history,
  className,
  toggleRef,
}: {
  /** The toggle's accessible name: what a click does. */
  toggleLabel: string;
  /** The toggle's tooltip, when it says more than the label (a shortcut). */
  toggleHint?: ReactNode;
  onToggle: () => void;
  history?: DesktopHistory;
  className?: string;
  /** The toggle button, for a host that moves focus to it after a re-render. */
  toggleRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <div className={cn('flex shrink-0 items-center gap-0.5', className)}>
      <Hint side="bottom" label={toggleHint ?? toggleLabel}>
        <Button
          type="button"
          variant="ghost"
          ref={toggleRef}
          aria-label={toggleLabel}
          onClick={onToggle}
          className={BAND_CONTROL}
        >
          <SidebarGlyph className="cn-rtl-flip size-4" />
        </Button>
      </Hint>
      <DesktopHistoryControls history={history} />
    </div>
  );
}
