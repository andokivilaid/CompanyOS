import { describe, expect, test } from 'bun:test';
import {
  CAPABILITY_TABS,
  PRIMARY_TABS,
  activeCapabilityTab,
  agentHref,
  capabilityTabHref,
  channelsHref,
  reviewHref,
  triggerHref,
} from './capability-tab-routes';
import { adminResourceRowOpen } from '../layout/project-settings-nav';

describe('CAPABILITY_TABS', () => {
  test('lists agent, skills, connectors, triggers, models, secrets, files, review, config in that order', () => {
    // Agents lead the bar (Marko, 2026-09-01): an agent is the one object a
    // person is granted access to, so it is the object Customize is built
    // around. Skills — the other thing you BUILD — follows; the rest is what
    // agents draw on. Review sat on the row from 2026-09-02 until 2026-10-02,
    // was a sidebar page until 2026-10-17, and is a tab again. Models led
    // before all of that (Jay, 2026-08-17).
    expect(CAPABILITY_TABS.map((t) => t.key)).toEqual([
      'agent',
      'skills',
      'connectors',
      'triggers',
      'reminders',
      'models',
      'secrets',
      'files',
      'review',
      'config',
    ]);
  });

  test('the primary group is Agents alone, and it is a prefix of the bar', () => {
    // Skills moved to the right of the seam (Marko, 2026-09-03): it is
    // something an agent draws on, like the rest of the library.
    expect(PRIMARY_TABS).toEqual(['agent']);
    expect(CAPABILITY_TABS.slice(0, PRIMARY_TABS.length).map((t) => t.key)).toEqual([
      ...PRIMARY_TABS,
    ]);
  });

  test('Channels is not a tab — it is a scope of Connectors', () => {
    // It was one, briefly. Asserted absent rather than merely left out of the
    // list above, so re-adding the key without re-adding a route fails here
    // instead of shipping a tab that 404s.
    expect(CAPABILITY_TABS.map((t) => t.key)).not.toContain('channels');
    expect(CAPABILITY_TABS.map((t) => t.label)).not.toContain('Channels');
  });

  test('channelsHref names the Connectors page and the scope that shows Channels', () => {
    // The one URL. `/workspaces/<id>/channels` redirects to it, `GRADUATED`
    // points at it, and the project-home Slack tile opens it — all through
    // this function, so none of them can drift from the param the page parses.
    expect(channelsHref('p1')).toBe('/workspaces/p1/settings/connectors?scope=channels');
  });


  test('the Agents tab keeps a singular key and a plural label', () => {
    // The key IS the URL segment (`/workspaces/<id>/agent`); pluralizing it here
    // would 404 the route while the tab still rendered.
    const agents = CAPABILITY_TABS.find((t) => t.label === 'Agents');
    expect(agents?.key).toBe('agent');
  });
});

describe('the Settings tab', () => {
  test('keys on `config`, never on `settings`', () => {
    // `/workspaces/<id>/settings` is the settings OVERLAY's deep-link route. Two
    // routes cannot share one segment, so the tab that holds project
    // configuration takes `config` and keeps the label a person reads.
    const settings = CAPABILITY_TABS.find((t) => t.label === 'Settings');
    expect(settings?.key).toBe('config');
    expect(CAPABILITY_TABS.map((t) => t.key)).not.toContain('settings');
  });
});

describe('capabilityTabHref', () => {
  test('builds a project-scoped path', () => {
    expect(capabilityTabHref('p1', 'skills')).toBe('/workspaces/p1/settings/skills');
    expect(capabilityTabHref('p1', 'agent')).toBe('/workspaces/p1/settings/agents');
    expect(capabilityTabHref('p1', 'triggers')).toBe('/workspaces/p1/settings/triggers');
  });
});

describe('reviewHref', () => {
  test('Review is a tab of the Inbox', () => {
    // Since 2026-11-04 Review is a top-level page; `/customize/review` redirects to it.
    expect(reviewHref('p1')).toBe('/workspaces/p1/review');
    expect(capabilityTabHref('p1', 'review')).toBe('/workspaces/p1/review');
    // The page draws no Customize bar, so it lights no Customize tab.
    expect(activeCapabilityTab('/workspaces/p1/review')).toBeNull();
  });
});

describe('triggerHref', () => {
  test('opens one trigger on the Triggers section, never through the /customize redirect that drops ?id', () => {
    expect(triggerHref('p1', 'nightly')).toBe('/workspaces/p1/settings/triggers?id=nightly');
    expect(triggerHref('p1', 'reminder.0123456789ab')).toBe('/workspaces/p1/settings/triggers?id=reminder.0123456789ab');
  });
});

describe('adminResourceRowOpen: the rule the settings page and its links share', () => {
  const triggers = { capability: 'triggers' as const };
  test('Triggers needs Settings access and the Triggers capability', () => {
    expect(adminResourceRowOpen(triggers, true, new Set(['triggers']))).toBe(true);
    expect(adminResourceRowOpen(triggers, false, new Set(['triggers']))).toBe(false);
    expect(adminResourceRowOpen(triggers, true, new Set())).toBe(false);
  });
  test('a member-open row needs only its capability', () => {
    expect(adminResourceRowOpen({ capability: 'agent', memberOpen: true }, false, new Set(['agent']))).toBe(true);
  });
});

describe('agentHref', () => {
  test('nests one agent under the Agents tab and encodes the manifest key', () => {
    expect(agentHref('p1', 'churn')).toBe('/workspaces/p1/settings/agents/churn');
    expect(agentHref('p1', 'a b/c')).toBe('/workspaces/p1/settings/agents/a%20b%2Fc');
  });
});

describe('activeCapabilityTab', () => {
  test("lights Agents on one agent's page, and only there among deeper paths", () => {
    expect(activeCapabilityTab(agentHref('p1', 'churn'))).toBe('agent');
    expect(activeCapabilityTab('/workspaces/p1/customize/agents/churn/')).toBe('agent');
    // Only the third segment `agent` earns the deeper match — a skill or a
    // trigger one level down is not a route and must not light a tab.
    expect(activeCapabilityTab('/workspaces/p1/settings/skills/foo')).toBeNull();
    expect(activeCapabilityTab('/workspaces/p1/customize/agents/a/b')).toBeNull();
  });
  test('lights Connectors on an app page and a connector page, and no deeper', () => {
    expect(activeCapabilityTab('/workspaces/p1/settings/connectors/resend')).toBe('connectors');
    expect(activeCapabilityTab('/workspaces/p1/settings/connectors/connected/resend-abc123')).toBe(
      'connectors',
    );
    expect(activeCapabilityTab('/workspaces/p1/settings/connectors/connected/resend-abc123/')).toBe(
      'connectors',
    );
    expect(
      activeCapabilityTab('/workspaces/p1/settings/connectors/connected/resend-abc123/x'),
    ).toBeNull();
    // Only `connectors` earns the six-segment match.
    expect(activeCapabilityTab('/workspaces/p1/settings/skills/a/b')).toBeNull();
  });
  test('matches the tab segment', () => {
    expect(activeCapabilityTab('/workspaces/p1/settings/agents')).toBe('agent');
    expect(activeCapabilityTab('/workspaces/p1/settings/connectors')).toBe('connectors');
    expect(activeCapabilityTab('/workspaces/p1/settings/skills')).toBe('skills');
    expect(activeCapabilityTab('/workspaces/p1/settings/triggers')).toBe('triggers');
  });
  test('tolerates a leading locale segment the host may not strip', () => {
    expect(activeCapabilityTab('/en/workspaces/p1/customize/agents')).toBe('agent');
    expect(activeCapabilityTab('/de/workspaces/p1/settings/connectors/resend')).toBe('connectors');
    expect(activeCapabilityTab('/en/workspaces/p1/customize/agents/churn')).toBe('agent');
  });
  test('ignores a trailing slash', () => {
    expect(activeCapabilityTab('/workspaces/p1/settings/skills/')).toBe('skills');
    expect(activeCapabilityTab('/workspaces/p1/customize/agents/')).toBe('agent');
  });
  test('returns null off the capability routes', () => {
    expect(activeCapabilityTab('/workspaces/p1/files')).toBeNull();
    expect(activeCapabilityTab('/workspaces/p1')).toBeNull();
    // `agents` is the OLD Customize section name, not this route.
    expect(activeCapabilityTab('/workspaces/p1/agents')).toBeNull();
  });
  test('does not match a deeper path that merely ends in a tab key', () => {
    // The Settings overlay is routable at /workspaces/<id>/settings/<tab>, and
    // its former schedules/webhooks tab ids still redirect through
    // `legacySectionRedirect`. Matching on the last segment alone reported
    // Settings as the capability tab and lit the sidebar's Customize row from
    // inside Settings.
    expect(activeCapabilityTab('/workspaces/p1/settings/schedules')).toBeNull();
    expect(activeCapabilityTab('/workspaces/p1/settings/webhooks')).toBeNull();
    // A tab key one level deeper under the overlay route is the overlay's
    // redirect, not this bar's tab.
    expect(activeCapabilityTab('/workspaces/p1/settings/review')).toBeNull();
    // The Settings tab's own path IS its tab; one level deeper is not.
    expect(activeCapabilityTab('/workspaces/p1/settings/general')).toBe('config');
    expect(activeCapabilityTab('/workspaces/p1/settings/general/general')).toBeNull();
  });
});
