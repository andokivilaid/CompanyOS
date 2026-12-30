import { expect, mock, test } from 'bun:test';
import type { App, ProjectTrigger } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '../../../translations/en.json';

// The Events section reads the API; the facts under test are above it.
const events = { ...(await import('./app-events')) };
mock.module('./app-events', () => ({ ...events, AppEventsSection: () => null }));
const { AppOverview } = await import('./app-overview');

const app: App = {
  app_id: 'app-1',
  account_id: 'acc-1',
  project_id: 'proj-1',
  slug: 'worker',
  name: 'Worker',
  url: 'https://worker.apps.example.test',
  access_mode: 'project',
  access_revision: 1,
  desired_state: 'running',
  active_deployment_id: 'dep-1',
  machine: { cpu: 1, memory_gb: 2, disk_gb: 10 },
  idle_timeout_seconds: 300,
  last_request_at: null,
  viewer_can_access: true,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const trigger = (slug: string, row: Partial<ProjectTrigger>): ProjectTrigger => ({
  slug,
  path: `kortix.yaml#triggers.${slug}`,
  name: '',
  type: 'cron',
  agent: 'agent',
  model: null,
  enabled: true,
  cron: null,
  run_at: null,
  timezone: 'UTC',
  secret_env: null,
  run: null,
  mode: null,
  interval_seconds: null,
  expect_event_within_seconds: null,
  event: null,
  prompt_template: '',
  session_mode: 'fresh',
  session_id: null,
  session_key: null,
  filter: null,
  session_access: { mode: 'project', memberIds: [], groupIds: [] },
  last_fired_at: null,
  webhook_url: null,
  ...row,
});

const calledBy = [
  trigger('nightly', { name: 'Nightly run', target: { app: 'worker', path: '/run', method: 'POST' } }),
  trigger('ping', { enabled: false, target: { app: 'worker', path: '', method: 'POST' } }),
];
const startsOn = [trigger('on-order', { name: 'On order', type: 'app', app: 'worker' })];
const unrelated = trigger('other', { type: 'app', app: 'another-app' });

type FactRow = [label: string | undefined, value: string | string[] | undefined];
const CALLED_BY: FactRow = ['Called by', ['Nightly run → /run', 'ping · Off']];
const STARTS_ON: FactRow = ['Starts agents on', ['On order']];
const LAST_EVENT: FactRow = ['Last event', 'None yet'];

/** Every facts list on the page: its rows as [label, text], or [label, items] for a list. */
function factLists(deployed: boolean, triggers: ProjectTrigger[]): FactRow[][] {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={enMessages}>
      <AppOverview
        projectId="proj-1"
        app={{ ...app, active_deployment_id: deployed ? 'dep-1' : null }}
        triggers={[...triggers, unrelated]}
      />
    </NextIntlClientProvider>,
  );
  return [...document.querySelectorAll('dl')].map((list) =>
    [...list.children].map((row) => {
      const items = [...row.querySelectorAll('li')].map((item) => item.textContent);
      return [row.querySelector('dt')?.textContent, items.length ? items : row.querySelector('dd')?.textContent];
    }),
  );
}

const cases: Array<[name: string, triggers: ProjectTrigger[], rows: FactRow[]]> = [
  ['called by only', calledBy, [CALLED_BY]],
  ['starts on only', startsOn, [STARTS_ON, LAST_EVENT]],
  ['both', [...startsOn, ...calledBy], [CALLED_BY, STARTS_ON, LAST_EVENT]],
  ['neither', [], []],
];

for (const [name, triggers, rows] of cases) {
  test(`a deployed App shows its trigger facts between Runs and Size: ${name}`, () => {
    const lists = factLists(true, triggers);
    expect(lists).toHaveLength(1);
    const [facts = []] = lists;
    const labels = facts.map(([label]) => label);
    expect(labels.slice(0, 2)).toEqual(['Status', 'Runs']);
    expect(labels.slice(-2)).toEqual(['Size', 'URL']);
    expect(facts.slice(2, -2)).toEqual(rows);
  });

  test(`an undeployed App shows the same facts in their own list: ${name}`, () => {
    expect(factLists(false, triggers)).toEqual(rows.length ? [rows] : []);
  });
}
