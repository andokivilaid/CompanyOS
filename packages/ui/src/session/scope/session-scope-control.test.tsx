import { describe, expect, test } from 'bun:test';
import { IntlTestProvider } from '../../test-utils/intl';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  SessionSecretsEditor,
  setAllSessionSecrets,
  setSessionConnectorConnection,
  toggleSessionSecret,
} from './session-scope-control';
import type { SessionScopeDraft, SessionScopeSelectionCatalog } from './session-scope-model';

const catalog: SessionScopeSelectionCatalog = {
  secrets: {
    status: 'ready',
    items: [
      { identifier: 'CALENDAR_TOKEN', name: 'Calendar token' },
      { identifier: 'CRM_TOKEN', name: 'CRM token' },
    ],
  },
  connector_connections: {
    status: 'ready',
    items: [
      {
        slug: 'calendar',
        name: 'Calendar',
        authorization_strategy: 'user',
        connections: [
          {
            connection_id: 'connection-calendar',
            label: 'My calendar',
            is_default: true,
          },
        ],
      },
      {
        slug: 'crm',
        name: 'CRM',
        authorization_strategy: 'project',
        connections: [
          {
            connection_id: 'connection-crm',
            label: 'Project CRM',
            is_default: true,
          },
        ],
      },
    ],
  },
};

const unavailable: SessionScopeSelectionCatalog = {
  secrets: { status: 'unavailable' },
  connector_connections: { status: 'unavailable' },
};

const messages = {
  sessionScope: {
    resetDefault: 'Reset to default',
    secrets: {
      unavailableTitle: 'Secret access is unavailable',
      unavailableDescription: 'The current secret selection stays unchanged.',
      useProjectDefault: 'Use the project default',
      empty: 'No secrets are available for this agent.',
      loading: 'Loading secrets…',
      yours: 'Yours',
    },
    layers: {
      fromAgent: 'From this Agent',
      fromYou: 'From you',
      addYourAccess: 'Add your access',
      fromYouHint: 'Applies to this chat from the next message.',
      myKortix: 'My Kortix works as you. It can reach everything you can.',
    },
  },
};

function withTranslations(children: React.ReactNode) {
  return (
    <IntlTestProvider locale="en" messages={messages} onError={() => {}}>
      {children}
    </IntlTestProvider>
  );
}

function renderSecrets(draft: SessionScopeDraft, scopeCatalog = catalog) {
  return renderToStaticMarkup(
    withTranslations(
      <SessionSecretsEditor draft={draft} catalog={scopeCatalog} onChange={() => {}} />,
    ),
  );
}

// The connector checklist (`SessionConnectorsEditor`, `setSessionConnectorEnabled`)
// is gone — the session overrides panel has no Connectors axis any more (see
// `session-overrides-toolbar.tsx`). Credentials are not a session-minting
// decision: the agent may use every account it is entitled to and names one at
// call time (`kortix connectors call --account`). `setSessionConnectorConnection`
// stays below — `connector_bindings` is still a real, programmatic-API concept
// (Kortix as a Backend).
describe('session scope editors', () => {
  test('a secrets catalog still loading says so, never "unavailable"', () => {
    const unavailable: SessionScopeSelectionCatalog = {
      secrets: { status: 'unavailable' },
      connector_connections: { status: 'unavailable' },
    };
    const html = renderToStaticMarkup(
      withTranslations(
        <SessionSecretsEditor draft={{}} catalog={unavailable} loading onChange={() => {}} />,
      ),
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('Loading secrets…');
    expect(html).not.toContain('Secret access is unavailable');
  });

  test('an inherited secrets axis keeps the project default checked', () => {
    // `null` is the INHERITED state, so the box that says "use the project
    // default" is the one that is on. Unchecking a secret is what converts the
    // axis into an explicit allowlist — an override is never created by
    // opening the panel.
    const html = renderSecrets({ secrets: null });

    expect(html).toContain('Use the project default');
    expect(html).toContain('Calendar token');
    expect(html).not.toContain('Reset to project default');
  });

  test('reports catalog failures instead of rendering an empty selection', () => {
    expect(renderSecrets({}, unavailable)).toContain('Secret access is unavailable');
  });
});

// Flag `kortix_v2_ux`: the same draft, drawn as "From this Agent" and "From you".
describe('layered secrets (kortix_v2_ux)', () => {
  const withOwn: SessionScopeSelectionCatalog = {
    ...catalog,
    secrets: {
      status: 'ready',
      items: [
        { identifier: 'EXAMPLE_API_KEY', name: 'EXAMPLE_API_KEY' },
        { identifier: 'EXAMPLE_PERSONAL_TOKEN', name: 'EXAMPLE_PERSONAL_TOKEN', own: true },
      ],
    },
  };
  const render = (draft: SessionScopeDraft, scopeCatalog: SessionScopeSelectionCatalog, myKortix: boolean) =>
    renderToStaticMarkup(
      withTranslations(
        <SessionSecretsEditor draft={draft} catalog={scopeCatalog} onChange={() => {}} layers={{ myKortix }} />,
      ),
    );

  test('a custom Agent lists its own secrets and folds the person\'s, closed and off', () => {
    const html = render({ secrets: null }, withOwn, false);
    expect(html).toContain('From this Agent');
    expect(html).toContain('EXAMPLE_API_KEY');
    expect(html).toContain('From you');
    expect(html).toContain('aria-expanded="false"');
    // Folded: the person's secret is not drawn until the group opens.
    expect(html).not.toContain('EXAMPLE_PERSONAL_TOKEN');
    expect(html).not.toContain('My Kortix works as you');
  });

  test('a person\'s secret already added keeps the group open', () => {
    const html = render({ secrets: ['EXAMPLE_API_KEY', 'EXAMPLE_PERSONAL_TOKEN'] }, withOwn, false);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('EXAMPLE_PERSONAL_TOKEN');
  });

  test('no secret of the person: no "From you" group', () => {
    expect(render({ secrets: null }, catalog, false)).not.toContain('From you');
  });

  test('My Kortix shows the one line in place of "From you"', () => {
    const html = render({ secrets: null }, catalog, true);
    expect(html).toContain('My Kortix works as you. It can reach everything you can.');
    expect(html).not.toContain('From you');
  });

  test('My Kortix with a named grant: no "everything you can" line, the person\'s secrets stay', () => {
    const html = render({ secrets: ['EXAMPLE_PERSONAL_TOKEN'] }, withOwn, true);
    expect(html).not.toContain('My Kortix works as you');
    expect(html).toContain('From you');
    expect(html).toContain('EXAMPLE_PERSONAL_TOKEN');
  });

  test('My Kortix with every secret denied: no "everything you can" line', () => {
    const empty: SessionScopeSelectionCatalog = { ...catalog, secrets: { status: 'ready', items: [] } };
    const html = render({ secrets: [] }, empty, true);
    expect(html).not.toContain('My Kortix works as you');
  });

  test('an Agent with no secrets of its own keeps "Use the project default" on top', () => {
    const onlyOwn: SessionScopeSelectionCatalog = {
      ...catalog,
      secrets: { status: 'ready', items: [{ identifier: 'EXAMPLE_PERSONAL_TOKEN', name: 'EXAMPLE_PERSONAL_TOKEN', own: true }] },
    };
    const html = render({ secrets: [] }, onlyOwn, false);
    expect(html).not.toContain('From this Agent');
    expect(html).toContain('Use the project default');
    expect(html.indexOf('Use the project default')).toBeLessThan(html.indexOf('From you'));
  });

  test('an empty catalog keeps "Use the project default", so an empty list stays possible', () => {
    const empty: SessionScopeSelectionCatalog = { ...catalog, secrets: { status: 'ready', items: [] } };
    const html = render({ secrets: null }, empty, false);
    expect(html).toContain('Use the project default');
    expect(html).toContain('No secrets are available for this agent.');
  });
});

describe('session scope control changes', () => {
  test('changes unrestricted secret access into an explicit allowlist when one secret is removed', () => {
    expect(toggleSessionSecret({ secrets: null }, catalog, 'CRM_TOKEN', false)).toEqual({
      secrets: ['CALENDAR_TOKEN'],
    });
  });

  test('preserves null and empty-list semantics when all-secret access changes', () => {
    expect(setAllSessionSecrets({ secrets: [] }, true)).toEqual({ secrets: null });
    expect(setAllSessionSecrets({ secrets: null }, false)).toEqual({ secrets: [] });
  });

  test('replaces one connection without changing other bindings', () => {
    const draft: SessionScopeDraft = {
      connector_bindings: {
        calendar: { connection_id: 'connection-calendar' },
        crm: { connection_id: 'connection-crm' },
      },
    };

    expect(setSessionConnectorConnection(draft, 'calendar', 'connection-calendar-2')).toEqual({
      connector_bindings: {
        calendar: { connection_id: 'connection-calendar-2' },
        crm: { connection_id: 'connection-crm' },
      },
      connector_bindings_inherited: false,
    });
    expect(setSessionConnectorConnection(draft, 'calendar', null)).toEqual({
      connector_bindings: {
        crm: { connection_id: 'connection-crm' },
      },
      connector_bindings_inherited: false,
    });
  });

  test('changes inherited connector defaults into an explicit replacement', () => {
    const draft: SessionScopeDraft = {
      connector_bindings: {
        calendar: { connection_id: 'connection-calendar' },
      },
      connector_bindings_inherited: true,
    };

    expect(setSessionConnectorConnection(draft, 'calendar', 'connection-calendar-2')).toEqual({
      connector_bindings: {
        calendar: { connection_id: 'connection-calendar-2' },
      },
      connector_bindings_inherited: false,
    });
    expect(setSessionConnectorConnection(draft, 'calendar', null)).toEqual({
      connector_bindings: {},
      connector_bindings_inherited: false,
    });
  });
});
