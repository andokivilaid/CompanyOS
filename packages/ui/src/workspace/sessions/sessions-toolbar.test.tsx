/**
 * Guards the one thing about this toolbar that fails silently: whether the
 * filter button is actually wired as a dropdown trigger.
 *
 * `Hint` spreads its extra props onto the Tooltip ROOT, not onto its child. So
 * `<DropdownMenuTrigger asChild><Hint><Button/></Hint></DropdownMenuTrigger>`
 * type-checks, lints, renders a perfectly normal-looking button — and drops the
 * trigger's onClick and ref on the floor. Clicking it does nothing at all.
 *
 * The menu trigger stamps `aria-haspopup="menu"` onto whatever DOM node it
 * resolves to. If that lands on the <button>, the composition is right; if the
 * order is inverted the attribute never reaches the button.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import frMessages from '../../../../../apps/web/translations/fr.json';
import { TooltipProvider } from '../../primitives/tooltip';
import { UiProvider, type UiI18nHost } from '../../providers/ui-provider';

import type { ProjectSession } from '@kortix/sdk';

import { SessionsToolbar } from './sessions-toolbar';

const SESSIONS = [
  { session_id: 's1', project_id: 'p1', status: 'running', metadata: {}, runtime_sessions: [] },
  { session_id: 's2', project_id: 'p1', status: 'completed', metadata: {}, runtime_sessions: [] },
] as unknown as ProjectSession[];

function render(overrides: Partial<Parameters<typeof SessionsToolbar>[0]> = {}, i18n?: UiI18nHost) {
  return renderToStaticMarkup(
    // The app mounts both at the root. Hint needs the tooltip provider to render
    // at all; the filter menu reads the feature flags and agents through queries.
    <QueryClientProvider client={new QueryClient()}>
      <UiProvider i18n={i18n}>
        <TooltipProvider>
          <SessionsToolbar
            projectId="p1"
            sessions={SESSIONS}
            reviewCountBySession={{}}
            scope="all"
            onScopeChange={() => {}}
            search=""
            onSearchChange={() => {}}
            onNewSession={() => {}}
            creatingSession={false}
            {...overrides}
          />
        </TooltipProvider>
      </UiProvider>
    </QueryClientProvider>,
  );
}

/** The <button> element carrying the given aria-label, or null. */
function buttonWithLabel(markup: string, label: string): string | null {
  const match = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`));
  return match?.[0] ?? null;
}

describe('SessionsToolbar — filter trigger wiring & inline search', () => {
  test('the filter button is the dropdown trigger, not a plain button', () => {
    const filterButton = buttonWithLabel(render(), 'Session view options');

    expect(filterButton).not.toBeNull();
    // The assertion that catches the inverted Hint/Trigger nesting.
    expect(filterButton).toContain('aria-haspopup="menu"');
  });

  test('the trigger renders closed, and is a real button element', () => {
    const filterButton = buttonWithLabel(render(), 'Session view options');

    expect(filterButton).toContain('data-state="closed"');
    expect(filterButton).toContain('type="button"');
  });

  test('renders an inline search input with accessible label directly', () => {
    const markup = render();
    expect(markup).toContain('aria-label="Search sessions"');
    expect(markup).toContain('placeholder="Search sessions or ID"');
  });

  test('localizes search and filter controls with the host catalog', () => {
    const markup = render({
      activeFilters: [
        { key: 'source:email', category: 'Source', label: 'E-mail', onRemove: () => {} },
        { key: 'label:alpha', category: 'Libellés', label: 'alpha', onRemove: () => {} },
      ],
      onClearAllFilters: () => {},
    }, {
      locale: 'fr',
      messages: {
        hardcodedUi: { i18nComplete: frMessages.hardcodedUi.i18nComplete },
        workspaceSessions: frMessages.workspaceSessions,
        sidebar: frMessages.sidebar,
      },
    });

    expect(markup).toContain('placeholder="Rechercher des sessions ou un ID"');
    expect(markup).toContain('aria-label="Filtres actifs"');
    expect(markup).toContain('aria-label="Retirer le filtre E-mail de la catégorie Source"');
    expect(markup).toContain('>Tout effacer<');
  });

  test('keeps scope navigation reachable when there are no sessions', () => {
    expect(buttonWithLabel(render({ sessions: [] }), 'Session view options')).not.toBeNull();
  });

  test('shows the shared link scope even on an empty list', () => {
    const markup = render({ sessions: [], scope: 'me' });
    expect(markup).toContain('Started by:');
    expect(markup).toContain('Mine');
  });

  test('renders active filter chips and keeps filter trigger reachable when results are empty', () => {
    const markup = render({
      sessions: [],
      activeFilters: [{ key: 'source:email', category: 'Source', label: 'Email', onRemove: () => {} }],
    });
    expect(buttonWithLabel(markup, 'Session view options')).not.toBeNull();
    expect(markup).toContain('Source:');
    expect(markup).toContain('Email');
  });
});
