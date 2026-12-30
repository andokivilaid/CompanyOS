'use client';

import type { App, BotTab as StoredBotTab, BotTabKind } from '@kortix/sdk';
import { useAppAccess, useArtifact, useBot, useFeatureFlag, useProjectApps, useSetBotTabs } from '@kortix/sdk/react';
import { CaretDownIcon, DotsThreeIcon, GlobeSimpleIcon, PencilSimpleIcon, PushPinSlashIcon, TargetIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { AppPreview } from '../../apps/app-preview';
import { appCan } from '../../apps/app-shared';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, undoToast } from '../../primitives/toast';
import { itemTab, type PanelSection, type PanelTab } from './bot-panel-tabs';
import { SECTION_ICON, SESSION_ICON } from './agent-panel-icons';
import { useUiHostConfig } from '../../providers/ui-provider';
import { PanelEmpty } from './bot-panel-empty';
import { StatusDot } from '../../primitives/status';
import { movedOnto, useDragOrder } from './drag-order';
import { NameField } from './name-field';
import { useArtifactChanged } from './panel-changes';

/** What can be kept in the Agent's header: an artifact, an App, a goal, a session, its terminal or its browser (by id), or a section of its panel (`page`). */
export interface Pinnable {
  kind: BotTabKind;
  id: string;
  label: string;
}

/** One pin: one of the Agent's stored tabs (`Bot.tabs`). `tabId` is the stored tab's own id. */
export interface AgentPin extends Pinnable {
  tabId: string;
}

/** The longest name a pin keeps. */
const TITLE_MAX = 60;
/** What a dragged pin carries. */
const PIN_DRAG = 'application/x-kortix-pin';
/** The most tabs an Agent keeps (`SPACE_TABS_MAX` in @kortix/api-contract). */
const TABS_MAX = 20;
/** The panel sections a `page` pin opens (`BOT_TAB_PAGES` in @kortix/api-contract). Browser and Tasks have their own header buttons. */
const PIN_PAGES: ReadonlySet<string> = new Set<PanelSection>(['drive', 'review', 'skills', 'triggers', 'connectors', 'artifacts', 'apps', 'goals']);
const TAB_KINDS: ReadonlySet<string> = new Set<BotTabKind>(['artifact', 'app', 'goal', 'session', 'terminal', 'browser', 'page']);
/** How long a removed pin can be brought back (ms). */
const TAB_UNDO_MS = 8_000;
const NO_STORED: readonly StoredBotTab[] = [];

/** The pin a panel tab makes; null: nothing the header can keep (a file, the Browser, Terminal and Tasks sections) (pure). */
export function pinOf(tab: PanelTab, sectionLabel: (section: PanelSection) => string): Pinnable | null {
  const { item } = tab;
  if (!item) return PIN_PAGES.has(tab.key) ? { kind: 'page', id: tab.key, label: sectionLabel(tab.key as PanelSection) } : null;
  if (item.kind === 'artifact') return item.url ? null : { kind: 'artifact', id: item.id, label: item.title };
  return item.kind === 'file' ? null : { kind: item.kind, id: item.id, label: item.title };
}

/** The panel tab a pin opens (pure). */
export function pinTab(pin: Pinnable): PanelTab {
  return pin.kind === 'page' ? { key: pin.id } : itemTab({ kind: pin.kind, id: pin.id, title: pin.label });
}

/** A new stored tab id for `tab`: its kind and target, unique in `list` (pure). */
function newTabId(tab: Pick<Pinnable, 'kind' | 'id'>, list: readonly StoredBotTab[]): string {
  const base = `${tab.kind}-${tab.id}`.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60);
  const taken = new Set(list.map((kept) => kept.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The stored form of a pin (pure). An empty label keeps its target as the title. */
function storedTab(tab: Pinnable, list: readonly StoredBotTab[]): StoredBotTab {
  return { id: newTabId(tab, list), title: (tab.label.trim() || tab.id).slice(0, TITLE_MAX), kind: tab.kind, ref: tab.id };
}

/**
 * What an Agent keeps in its header: stored on the Agent, the same for every member who opens it. A
 * change shows at once and goes back, with a toast, when the server refuses it.
 */
export function useAgentPins(projectId: string, botId: string, /** The viewer may change the Agent's tabs (`access.configure`). */ canEdit: boolean) {
  const t = useTranslations('botPage.add');
  const bot = useBot(projectId, botId);
  const setTabs = useSetBotTabs(projectId);
  const stored = bot.data?.tabs ?? NO_STORED;
  // What the Agent keeps when Undo is pressed, seconds after the removal.
  const latest = useRef(stored);
  useEffect(() => {
    latest.current = stored;
  }, [stored]);
  // A pin may name an App by its slug; the panel names it by its id. Read only when an App is pinned.
  const apps = useProjectApps(stored.some((tab) => tab.kind === 'app') ? projectId : null).data;
  // Goals can be turned off after one was pinned: its pin waits, stored, until they are on again.
  const goalsFlag = useFeatureFlag(projectId, 'goals');
  const goalsOff = !goalsFlag.isLoading && !goalsFlag.enabled;
  const { standaloneGoalsEnabled } = useUiHostConfig();
  const pins = useMemo(
    () =>
      stored.flatMap((tab): AgentPin[] =>
        // A kind a newer server stores is kept, not drawn.
        !TAB_KINDS.has(tab.kind) || (tab.kind === 'page' && !PIN_PAGES.has(tab.ref)) || (goalsOff && tab.kind === 'goal') ||
        ((goalsOff || !standaloneGoalsEnabled) && tab.kind === 'page' && tab.ref === 'goals')
          ? []
          : [{ tabId: tab.id, kind: tab.kind, id: tab.kind === 'app' ? (appOf(apps, tab.ref)?.app_id ?? tab.ref) : tab.ref, label: tab.title }],
      ),
    [stored, apps, goalsOff, standaloneGoalsEnabled],
  );
  const { mutate } = setTabs;
  const write = useCallback((next: StoredBotTab[]) => mutate({ botId, tabs: next }, { onError: () => errorToast(t('saveFailed')) }), [mutate, botId, t]);
  const find = useCallback((target: Pinnable) => pins.find((pin) => pin.kind === target.kind && pin.id === target.id) ?? null, [pins]);
  const add = useCallback(
    (target: Pinnable) => {
      if (find(target)) return;
      if (stored.length >= TABS_MAX) return void errorToast(t('full', { count: TABS_MAX }));
      write([...stored, storedTab(target, stored)]);
    },
    [stored, find, write, t],
  );
  const remove = useCallback(
    (pin: AgentPin) => {
      const at = stored.findIndex((kept) => kept.id === pin.tabId);
      const gone = stored[at];
      if (!gone) return;
      write(stored.filter((kept) => kept !== gone));
      // The pin goes for every member, so a slip is one click to take back, into its old place.
      undoToast(t('unpinned', { name: pin.label }), {
        id: `agent-tab-removed-${gone.id}`,
        duration: TAB_UNDO_MS,
        undoLabel: t('undo'),
        onUndo: () => {
          const now = latest.current;
          if (now.some((kept) => kept.kind === gone.kind && kept.ref === gone.ref)) return;
          write([...now.slice(0, at), gone, ...now.slice(at)]);
        },
      });
    },
    [stored, write, t],
  );
  const rename = useCallback((pin: AgentPin, label: string) => write(stored.map((kept) => (kept.id === pin.tabId ? { ...kept, title: label.slice(0, TITLE_MAX) } : kept))), [stored, write]);
  /** One pin (`tabId`) to the place of another. */
  const move = useCallback((from: string, onto: string) => write(movedOnto(stored, from, onto, (kept) => kept.id)), [stored, write]);
  return useMemo(() => ({ pins, canEdit, find, add, remove, rename, move }), [pins, canEdit, find, add, remove, rename, move]);
}
export type AgentPins = ReturnType<typeof useAgentPins>;

/** Where this browser kept an Agent's tabs before they were stored on the Agent. */
const browserTabsKey = (projectId: string, botId: string) => `kortix:bot-tabs:${projectId}:${botId}`;
/** The Agents whose browser-kept tabs this page load has handled. */
const movedBrowserTabs = new Set<string>(); // replica-local: a once-per-page-load guard for this browser's own localStorage.

/** The tabs this browser kept, as stored tabs: known kinds and pages only, each target once, at most 20 (pure). */
export function browserTabsToStored(raw: string): StoredBotTab[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: StoredBotTab[] = [];
  for (const item of value as Array<Record<string, unknown> | null>) {
    if (out.length >= TABS_MAX) break;
    if (!item || typeof item.kind !== 'string' || typeof item.id !== 'string' || typeof item.label !== 'string') continue;
    const kind = item.kind as BotTabKind;
    const ref = item.id.trim();
    if (!TAB_KINDS.has(kind) || !ref || ref.length > 2_048 || (kind === 'page' && !PIN_PAGES.has(ref))) continue;
    if (out.some((kept) => kept.kind === kind && kept.ref === ref)) continue;
    out.push(storedTab({ kind, id: ref, label: item.label }, out));
  }
  return out;
}

/**
 * Moves the tabs this browser kept for an Agent (before tabs were stored on the Agent) onto the
 * Agent, once: when the Agent has no tabs yet and the viewer may change them. The browser's copy is
 * deleted once stored, or at once when the Agent already has tabs. A viewer who may not change
 * them keeps the browser's copy for someone who may.
 */
export function useMoveBrowserTabs(projectId: string, botId: string, canEdit: boolean) {
  const bot = useBot(projectId, botId);
  const setTabs = useSetBotTabs(projectId);
  const stored = bot.data?.tabs;
  const { mutate } = setTabs;
  useEffect(() => {
    // Not loaded, or a server that stores no tabs: nothing to compare with.
    if (stored === undefined) return;
    const key = browserTabsKey(projectId, botId);
    if (movedBrowserTabs.has(key)) return;
    let raw: string | null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      return;
    }
    if (raw === null) return;
    const forget = () => {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Storage off: nothing to delete.
      }
    };
    if (stored.length > 0) {
      movedBrowserTabs.add(key);
      forget();
      return;
    }
    if (!canEdit) return;
    movedBrowserTabs.add(key);
    const local = browserTabsToStored(raw);
    if (local.length === 0) return forget();
    // A refusal keeps the browser's copy: the next page load tries again.
    mutate({ botId, tabs: local }, { onSuccess: forget, onError: () => movedBrowserTabs.delete(key) });
  }, [stored, projectId, botId, canEdit, mutate]);
}

/** A kept artifact's glyph: its kind (doc, sheet, slides, page). A doc's until the artifact loads. */
export function ArtifactTabGlyph({ projectId, id }: { projectId: string; id: string }) {
  const artifact = useArtifact(projectId, id);
  const Glyph = KIND_GLYPH[artifact.data ? artifactKindOf(artifact.data) : 'doc'];
  return <Glyph />;
}

/** The App a tab keeps: by its id, or by its slug (the agent may store either). */
export const appOf = (apps: readonly App[] | undefined, ref: string) => apps?.find((candidate) => candidate.app_id === ref) ?? apps?.find((candidate) => candidate.slug === ref);

/** A kept App's own icon. A globe until the Apps load, or for an App that is gone. */
export function AppTabGlyph({ projectId, id }: { projectId: string; id: string }) {
  const apps = useProjectApps(projectId);
  const app = appOf(apps.data, id);
  return app ? <AppIcon app={app} /> : <GlobeSimpleIcon />;
}

/** The blue dot of a kept artifact that changed since this person last opened it, on the glyph's corner. */
export function ChangedDot({ projectId, id, shown }: { projectId: string; id: string; shown: boolean }) {
  const t = useTranslations('botPage.add');
  if (!useArtifactChanged(projectId, id, shown)) return null;
  return (
    <span role="img" aria-label={t('changed')} className="absolute start-5 top-1 flex">
      <StatusDot tone="info" className="size-1.5" />
    </span>
  );
}

function PinGlyph({ projectId, pin }: { projectId: string; pin: AgentPin }) {
  if (pin.kind === 'artifact') return <ArtifactTabGlyph projectId={projectId} id={pin.id} />;
  if (pin.kind === 'app') return <AppTabGlyph projectId={projectId} id={pin.id} />;
  if (pin.kind === 'goal') return <TargetIcon />;
  const Glyph = pin.kind === 'page' ? SECTION_ICON[pin.id as PanelSection] : SESSION_ICON[pin.kind];
  return <Glyph />;
}

/**
 * What the Agent keeps in its header, after its name: nothing until something is pinned. A pin opens
 * its tab in the panel beside the chat; the one on show, pressed again, closes the panel. A pin keeps a
 * readable name: those that do not fit wait in the menu at the end. For a viewer who may change the
 * Agent, hover (or keyboard focus) puts a ⋯ menu in the glyph's slot, with Unpin.
 */
export function AgentPinBar({
  projectId,
  pins: { pins, canEdit, remove, rename, move },
  active,
  onOpen,
}: {
  projectId: string;
  pins: AgentPins;
  /** The key of the tab the panel shows; null: the panel is closed. */
  active: string | null;
  onOpen: (tab: PanelTab) => void;
}) {
  const t = useTranslations('botPage.add');
  const { list, shown, gap } = useFit(pins.map((pin) => `${pin.tabId}:${pin.label}`).join('|'));
  const [naming, setNaming] = useState<string | null>(null);
  // Rename opens a field where the menu's button was: the menu must not take the focus back.
  const renaming = useRef(false);
  const order = useDragOrder(PIN_DRAG, pins.map((pin) => pin.tabId), move, canEdit && naming === null);
  if (pins.length === 0) return null;
  const rest = pins.slice(shown);
  const restOn = rest.some((pin) => pinTab(pin).key === active);
  return (
    <nav aria-label={t('tabsLabel')} className="flex min-w-0 items-center gap-0.5">
      <span aria-hidden className="bg-border mx-1 h-4 w-px shrink-0" />
      {/* One line tall: a pin that does not fit wraps under it, out of sight, and the menu lists it. */}
      <div ref={list} className="flex h-[26px] min-w-0 flex-wrap gap-0.5 overflow-hidden">
        {pins.map((pin, at) => {
          const on = pinTab(pin).key === active;
          return (
            <span key={pin.tabId} {...order.props(pin.tabId)} inert={at >= shown || undefined} className={cn('group/tab relative flex max-w-full min-w-0 items-center', order.className(pin.tabId))}>
              {naming === pin.tabId ? (
                <span className="bg-active flex h-[26px] w-44 min-w-0 items-center rounded-lg px-2">
                  <NameField
                    name={pin.label}
                    label={t('rename')}
                    maxLength={TITLE_MAX}
                    className="md:text-sm"
                    onDone={(name) => {
                      setNaming(null);
                      if (name && name !== pin.label) rename(pin, name);
                    }}
                  />
                </span>
              ) : (
              <button
                type="button"
                title={pin.label}
                aria-pressed={on}
                onClick={() => onOpen(pinTab(pin))}
                className={cn(
                  'duration-fast focus-visible:ring-ring flex h-[26px] max-w-44 min-w-0 items-center gap-1.5 rounded-lg px-2 text-sm transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-inset',
                  on ? 'bg-active text-foreground font-medium' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                )}
              >
                {/* The glyph gives way only while the ⋯ button shows over it, so a pin just clicked keeps it. */}
                <span
                  className={cn(
                    'text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4',
                    canEdit && 'group-hover/tab:opacity-0 group-has-data-[state=open]/tab:opacity-0 group-has-[[data-tab-menu]:focus-visible]/tab:opacity-0',
                  )}
                >
                  <PinGlyph projectId={projectId} pin={pin} />
                </span>
                <span className="truncate">{pin.label}</span>
                {pin.kind === 'artifact' ? <ChangedDot projectId={projectId} id={pin.id} shown={on} /> : null}
              </button>
              )}
              {canEdit && naming !== pin.tabId ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      data-tab-menu
                      aria-label={t('options', { name: pin.label })}
                      className="text-muted-foreground hover:text-foreground absolute start-1 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                    >
                      <DotsThreeIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    onCloseAutoFocus={(event) => {
                      if (renaming.current) event.preventDefault();
                      renaming.current = false;
                    }}
                  >
                    <DropdownMenuItem
                      onSelect={() => {
                        renaming.current = true;
                        setNaming(pin.tabId);
                      }}
                    >
                      <PencilSimpleIcon /> {t('rename')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => remove(pin)}>
                      <PushPinSlashIcon /> {t('unpin')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </span>
          );
        })}
      </div>
      {rest.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* Beside the last pin that fits, not at the end of the free width. Moved, not laid out: the pins' room stays the same. */}
            <Button variant="ghost" size="sm" style={{ transform: `translateX(${-gap}px)` }} aria-label={t('morePins', { count: rest.length })} className={cn('text-muted-foreground hover:text-foreground shrink-0 gap-1 px-2 tabular-nums', restOn && 'bg-active text-foreground')}>
              +{rest.length}
              <CaretDownIcon className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {rest.map((pin) => (
              <DropdownMenuItem key={pin.tabId} onSelect={() => onOpen(pinTab(pin))}>
                <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">
                  <PinGlyph projectId={projectId} pin={pin} />
                </span>
                <span className="max-w-56 truncate">{pin.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </nav>
  );
}

/** How many children of `list` sit on its first line and the free width after them, measured on every resize. `content` changes when they do. */
function useFit(content: string) {
  const list = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ shown: Number.POSITIVE_INFINITY, gap: 0 });
  useLayoutEffect(() => {
    const row = list.current;
    if (!row) return;
    const measure = () => {
      const items = [...row.children] as HTMLElement[];
      const wrapped = items.findIndex((item) => item.offsetTop > items[0]!.offsetTop);
      const shown = wrapped < 0 ? Number.POSITIVE_INFINITY : wrapped;
      const last = items[wrapped - 1];
      const gap = last ? Math.round(row.clientWidth - (last.offsetLeft - items[0]!.offsetLeft) - last.offsetWidth) : 0;
      setFit((old) => (old.shown === shown && old.gap === gap ? old : { shown, gap }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [content]);
  return { list, ...fit };
}

/** A kept App, live, filling the panel. */
export function BotAppFrame({ projectId, appId }: { projectId: string; appId: string }) {
  const t = useTranslations('botPage.panel');
  const apps = useProjectApps(projectId);
  const app = appOf(apps.data, appId);
  const live = !!app && !!app.active_deployment_id && appCan(app, 'preview') && app.viewer_can_access !== false;
  const access = useAppAccess(projectId, live && app ? app.app_id : null, { policy: false, session: live });
  if (!app) return apps.isLoading ? <Skeleton className="m-3 min-h-0 flex-1 rounded-lg" /> : <PanelEmpty>{t('appGone')}</PanelEmpty>;
  return (
    <AppPreview
      app={app}
      url={access.session.data?.url ?? null}
      accessError={access.session.isError}
      accessCause={access.session.error}
      workspaceId={projectId}
      interactive
      className="h-full"
    />
  );
}
