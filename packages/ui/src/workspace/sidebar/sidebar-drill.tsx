'use client';

import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';

import { isWorkspaceSettingsPath } from '../admin/simple-settings';
import { useWorkspaceSettingsRailStore } from '../../internal/stores/workspace-settings-rail-store';
import { cn } from '../../internal/lib/utils';
import { useUiPathname, useUiSearchParams } from '../../providers/ui-provider';
import { SettingsBackRow, WorkspaceSettingsSidebarNav } from './workspace-settings-sidebar-nav';

/**
 * Workspace settings drills the project sidebar: the main nav (`children`) and
 * the settings nav stand in the same place and crossfade, with Back in the
 * header (`SidebarHeaderStart`) or, with `hideBack` off, on top of the nav. The
 * route is the state, so a reload or a shared link opens the panel already
 * drilled, with no motion.
 *
 * The parts here are the only ones of the sidebar that read the route. `children` is
 * created by the parent, so a navigation re-renders these two layers and not
 * the sidebar's nav, switcher or session list.
 *
 * The fade does the work; a shift of 5.5px only says which way it went: the
 * settings nav settles in from the right as the main nav leaves to the left,
 * reversed on Back. More travel makes two texts slide over each other. The
 * header swaps the same way, and nothing else of the sidebar moves.
 * `ease-default` starts fast, so the swap answers the click at once. The
 * leaving layer takes 150ms, the arriving one 200ms. Reduced motion keeps the
 * fade and drops the shift. The hidden layer is inert. Both stay mounted: the
 * session list keeps its scroll and open groups.
 */
/** On `<html>` while the last input was a key: a keyboard swap is instant (motion.md: never animate a keyboard action). */
const INSTANT = 'data-drill-instant';
/** `will-change` gives a layer its own compositor layer, so the swap keeps its frames while the main thread mounts the next page. */
const LAYER = 'transition-[translate,opacity] ease-default will-change-[translate,opacity] in-data-drill-instant:transition-none';
const SHOWN = 'duration-moderate';
const HIDDEN = 'pointer-events-none opacity-0 duration-normal';
const MAIN_HIDDEN = cn(HIDDEN, 'motion-safe:-translate-x-1.5');
const SETTINGS_HIDDEN = cn(HIDDEN, 'motion-safe:translate-x-1.5');

/**
 * Records where the sidebar's Back row returns to: the last page of this
 * project outside settings. Moving between settings sections never changes
 * it, so Back leaves settings in one click however many sections were opened.
 * Mounted outside `<Sidebar>`: on mobile the sheet unmounts its content while
 * closed, and a navigation then must still be recorded.
 */
export function SettingsReturnTracker({ projectId }: { projectId: string }) {
  const pathname = useUiPathname();
  const search = useUiSearchParams().toString();
  const setReturnTo = useWorkspaceSettingsRailStore((s) => s.setReturnTo);
  // `/settings/<section>` is the settings page too.
  useEffect(() => {
    // A project switch can commit the new id before the new path.
    if (isWorkspaceSettingsPath(pathname) || !pathname?.includes(`/${projectId}`)) return;
    setReturnTo(projectId, search ? `${pathname}?${search}` : pathname);
  }, [pathname, search, projectId, setReturnTo]);
  return null;
}

/**
 * Whether the sidebar shows settings, for its two layers and its header. The
 * swap starts on the click, not when the route commits. The route can take a
 * few hundred milliseconds to load, and a swap that waits for it reads as
 * unrelated to the click, then runs while the settings page mounts and drops
 * frames. The click's answer is held until the path changes; a click that
 * opens a new tab (modifier keys, middle button) is not a drill.
 */
function useSettingsDrill() {
  const pathname = useUiPathname();
  const intent = useWorkspaceSettingsRailStore((s) => s.drillIntent);
  const setIntent = useWorkspaceSettingsRailStore((s) => s.setDrillIntent);
  const drilled = intent && intent.at === pathname ? intent.drilled : isWorkspaceSettingsPath(pathname);
  const refused = useRef(false);
  /**
   * The swap starts in the bubble phase, after the link's own handler. Started
   * in the capture phase, it re-renders between the two: on a real click React
   * commits before the bubble phase runs, a link that the swap unmounts never
   * gets its handler, and the browser follows it as a full page load. The
   * capture phase only notes a click that something above already answered.
   */
  const drillOnClick = (to: boolean) => ({
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      refused.current = event.defaultPrevented;
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (refused.current || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as HTMLElement).closest('a[href]');
      if (!link || (link as HTMLAnchorElement).target === '_blank') return;
      if (isWorkspaceSettingsPath(link.getAttribute('href') ?? '') !== to) return;
      setIntent({ at: pathname, drilled: to });
    },
  });
  return { drilled, drillOnClick };
}

/**
 * The start of the sidebar's header: the workspace switcher (`children`), or
 * Back while settings is open, where the header holds only Back and the
 * sidebar toggle.
 */
export function SidebarHeaderStart({
  projectId,
  onNavigate,
  children,
}: {
  projectId: string;
  onNavigate: () => void;
  children: ReactNode;
}) {
  const { drilled, drillOnClick } = useSettingsDrill();
  return (
    <div className="relative flex min-w-0 flex-1 items-center">
      <div inert={drilled} className={cn('flex min-w-0 flex-1 items-center', LAYER, drilled ? MAIN_HIDDEN : SHOWN)}>
        {children}
      </div>
      <div
        inert={!drilled}
        {...drillOnClick(false)}
        className={cn('absolute inset-0 flex items-center *:flex-1', LAYER, drilled ? SHOWN : SETTINGS_HIDDEN)}
      >
        <SettingsBackRow projectId={projectId} shown={drilled} onNavigate={onNavigate} />
      </div>
    </div>
  );
}

/** A header control that settings does without (search). Hidden, it leaves the row, so Back takes its width, and fades out where it stood. */
export function HiddenInSettings({ children }: { children: ReactNode }) {
  const { drilled } = useSettingsDrill();
  return (
    <div inert={drilled} className={cn('flex', LAYER, drilled ? cn('absolute right-full mr-0.5', MAIN_HIDDEN) : SHOWN)}>
      {children}
    </div>
  );
}

export function SidebarDrill({
  projectId,
  onNavigate,
  hideBack = false,
  drilledOverride,
  instant = false,
  children,
}: {
  /** The swap has no fade (the icon rail: its buttons pick the list, so there is no drill to show). */
  instant?: boolean;
  projectId: string;
  /** Set: show this layer whatever the route says (the icon rail's hover, `sidebar_rail`). */
  drilledOverride?: boolean;
  /** The settings layer has no Back row (it is in the header, or the icon rail is the way out). */
  hideBack?: boolean;
  /** Called after a click in the settings nav (mobile closes the sheet). */
  onNavigate: () => void;
  children: ReactNode;
}) {
  const pathname = useUiPathname();
  const { drilled: routeDrilled, drillOnClick } = useSettingsDrill();
  const drilled = drilledOverride ?? routeDrilled;
  // The path changed: the click is answered, so drop it. A kept intent matched
  // again when the window came back to the page it was made on without a click
  // in this sidebar (a desktop tab switch, a closed tab, browser Back), and
  // the settings nav stayed over a page outside settings.
  const setIntent = useWorkspaceSettingsRailStore((s) => s.setDrillIntent);
  useEffect(() => () => setIntent(null), [pathname, setIntent]);

  // The last input decides whether the swap moves, written to the DOM so no
  // render waits on it. A route change with no input of its own (browser Back,
  // a swipe) follows the last input too, so after typing it is instant. The
  // keyboard swap also moves focus into the new layer, since the link that had
  // it is now inert.
  const mainLayerRef = useRef<HTMLDivElement>(null);
  const settingsLayerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = () => document.documentElement.setAttribute(INSTANT, '');
    const onPointer = () => document.documentElement.removeAttribute(INSTANT);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPointer, true);
    };
  }, []);
  const previousDrilled = useRef(drilled);
  useEffect(() => {
    if (previousDrilled.current === drilled) return;
    previousDrilled.current = drilled;
    const incoming = drilled ? settingsLayerRef.current : mainLayerRef.current;
    const outgoing = drilled ? mainLayerRef.current : settingsLayerRef.current;
    if (!incoming || !document.documentElement.hasAttribute(INSTANT)) return;
    const active = document.activeElement;
    if (active && active !== document.body && !outgoing?.contains(active)) return;
    incoming.querySelector<HTMLElement>('a[href], button:not([disabled])')?.focus();
  }, [drilled]);

  return (
    <>
      <div
        ref={mainLayerRef}
        inert={drilled}
        {...drillOnClick(true)}
        className={cn(
          'flex h-full min-h-0 flex-col space-y-2',
          LAYER,
          drilled ? MAIN_HIDDEN : SHOWN,
          instant && 'transition-none motion-safe:translate-x-0',
        )}
      >
        {children}
      </div>
      <div
        ref={settingsLayerRef}
        inert={!drilled}
        {...drillOnClick(false)}
        className={cn(
          'absolute inset-0',
          LAYER,
          drilled ? SHOWN : SETTINGS_HIDDEN,
          instant && 'transition-none motion-safe:translate-x-0',
        )}
      >
        <WorkspaceSettingsSidebarNav projectId={projectId} shown={drilled} onNavigate={onNavigate} hideBack={hideBack} />
      </div>
    </>
  );
}
