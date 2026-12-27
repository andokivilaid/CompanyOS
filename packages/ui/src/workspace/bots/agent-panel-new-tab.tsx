'use client';

import { useStandaloneGoals } from '../sidebar/footer/project-goals-nav';
import { useArtifacts, useProjectGoals } from '@kortix/sdk/react';
import { FolderSimpleIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { useDriveAvailability } from '../../files/drives/use-drives';
import { useLocale, useTranslations } from '../../i18n';
import { goalIconState, GoalStatusIcon } from '../../internal/goals/goal-meta';
import { relativeTime } from '../../internal/lib/relative-time';
import { cn } from '../../lib/utils';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { useAgentApps } from './agent-panel-apps';
import { useAgentPanel } from './agent-panel-context';
import { agentGoals, useOpenGoal } from './agent-panel-goals';
import { SECTION_ICON } from './agent-panel-icons';
import { agentArtifacts } from './bot-panel-artifacts';
import { itemTab, PANEL_SECTIONS, type PanelSection } from './bot-panel-tabs';

/** How many things the page lists: the newest with no search, the matches with one. */
const RECENT = 5;
const MATCHES = 20;

interface Choice {
  id: string;
  label: string;
  icon: ReactNode;
  open: () => void;
  /** ISO 8601. Absent: a section. */
  at?: string;
}

/** The sections this Agent's panel can open here. */
export function usePanelSections(): PanelSection[] {
  const { projectId, folder } = useAgentPanel();
  const goals = useStandaloneGoals(projectId);
  const drive = useDriveAvailability(projectId).enabled;
  return PANEL_SECTIONS.filter((section) => (section === 'goals' ? goals : section === 'drive' ? drive || folder : true));
}

/**
 * The page "+" opens: every section as a card, and what the Agent made last under them. Search finds a
 * section, an artifact, an App or a goal by name, whoever made it. The field has the focus: arrows
 * move, Enter opens.
 */
export function NewTabPage() {
  const t = useTranslations('botPage.panel');
  const locale = useLocale();
  const { projectId, agentName, sessions, open } = useAgentPanel();
  const sections = usePanelSections();
  // A chat on one mounted session has its computer's own terminal and files: they open in this panel's place.
  const computer = useOptionalSessionPanel();
  const [query, setQuery] = useState('');
  const needle = useDeferredValue(query.trim().toLowerCase());
  const artifacts = useArtifacts(projectId, { scope: 'all' }).data;
  const { apps, mine } = useAgentApps();
  const goals = useProjectGoals(sections.includes('goals') ? projectId : null).data;
  const openGoal = useOpenGoal();

  const cards = useMemo(
    () =>
      [
        ...sections.map((section): Choice => {
          const Glyph = SECTION_ICON[section];
          return { id: section, label: t(`tab.${section}`), icon: <Glyph />, open: () => (section === 'terminal' && computer ? computer.openTerminal() : open({ key: section })) };
        }),
        ...(computer ? [{ id: 'files', label: t('files'), icon: <FolderSimpleIcon />, open: () => computer.openFiles() }] : []),
      ].filter((card) => card.label.toLowerCase().includes(needle)),
    [sections, computer, open, t, needle],
  );
  const things: Choice[] = [
    ...(needle ? (artifacts ?? []) : agentArtifacts(artifacts ?? [], agentName, new Set(sessions.map((session) => session.session_id)))).map((item) => {
      const Glyph = KIND_GLYPH[artifactKindOf(item)];
      return { id: `artifact-${item.artifact_id}`, label: item.title, icon: <Glyph />, at: item.updated_at, open: () => open(itemTab({ kind: 'artifact', id: item.artifact_id, title: item.title })) };
    }),
    ...((needle ? apps : mine) ?? []).map((app) => ({
      id: `app-${app.app_id}`,
      label: app.name,
      icon: <AppIcon app={app} />,
      at: app.updated_at,
      open: () => open(itemTab({ kind: 'app', id: app.app_id, title: app.name })),
    })),
    ...(needle ? (goals ?? []) : agentGoals(goals ?? [], agentName)).map((goal) => ({
      id: `goal-${goal.goalId}`,
      label: goal.record.title,
      icon: <GoalStatusIcon state={goalIconState(goal)} />,
      at: goal.record.updated_at,
      open: () => openGoal(goal),
    })),
  ]
    .filter((item) => item.label.toLowerCase().includes(needle))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, needle ? MATCHES : RECENT);
  const choices = [...cards, ...things];

  const listId = useId();
  const [at, setAt] = useState(-1);
  // With words typed, Enter opens the first match; with none, nothing is chosen until an arrow key.
  const chosen = at >= 0 ? Math.min(at, choices.length - 1) : needle ? 0 : -1;
  const chosenId = choices[chosen] ? `${listId}-${choices[chosen].id}` : undefined;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (at >= 0 && chosenId) root.current?.ownerDocument.getElementById(chosenId)?.scrollIntoView?.({ block: 'nearest' });
  }, [at, chosenId]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      setQuery('');
      setAt(-1);
    } else if (event.key === 'Enter' && choices[chosen]) {
      event.preventDefault();
      choices[chosen].open();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && choices.length > 0) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setAt(chosen < 0 ? (step > 0 ? 0 : choices.length - 1) : (chosen + step + choices.length) % choices.length);
    }
  };
  const option = (choice: Choice) => ({
    id: `${listId}-${choice.id}`,
    role: 'option',
    'aria-selected': choices[chosen]?.id === choice.id,
    tabIndex: -1,
    onClick: choice.open,
  });

  return (
    <div ref={root} className="@container/new min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-lg flex-col gap-4 px-3 py-2.5 @xl/new:pt-[12vh] @xl/new:pb-10">
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            type="text"
            size="sm"
            autoFocus
            autoComplete="off"
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={chosenId}
            aria-autocomplete="list"
            placeholder={t('newTab.search')}
            aria-label={t('newTab.search')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setAt(-1);
            }}
            onKeyDown={onKeyDown}
          />
        </InputGroupSearch>
        <div id={listId} role="listbox" aria-label={t('addTab')} className="flex flex-col gap-4">
          {cards.length > 0 ? (
            <div role="group" aria-label={t('newTab.sections')} className="grid grid-cols-2 gap-2 @md/new:grid-cols-3">
              {cards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  {...option(card)}
                  className="bg-card hover:bg-hover aria-selected:bg-active duration-fast flex min-w-0 flex-col items-start gap-3 rounded-xl border p-3 text-left text-sm transition-colors outline-none select-none [&_svg]:size-5"
                >
                  <span className="text-muted-foreground flex">{card.icon}</span>
                  <span className="text-foreground w-full truncate">{card.label}</span>
                </button>
              ))}
            </div>
          ) : null}
          {things.length > 0 ? (
            <div role="group" aria-labelledby={needle ? undefined : `${listId}-recent`} aria-label={needle ? t('newTab.matches') : undefined}>
              {needle ? null : (
                <h3 id={`${listId}-recent`} className="text-muted-foreground px-3 pb-1 text-xs">
                  {t('newTab.recent')}
                </h3>
              )}
              {things.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  {...option(item)}
                  className={cn('hover:bg-hover aria-selected:bg-active duration-fast flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-3 text-left text-sm transition-colors outline-none select-none')}
                >
                  <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{item.icon}</span>
                  <span className="text-foreground min-w-0 flex-1 truncate">{item.label}</span>
                  {item.at ? <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{relativeTime(item.at, locale)}</span> : null}
                </button>
              ))}
            </div>
          ) : null}
          {choices.length === 0 ? <p className="text-muted-foreground px-3 py-6 text-center text-sm">{t('noMatch')}</p> : null}
        </div>
      </div>
    </div>
  );
}
