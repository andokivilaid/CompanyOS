import { describe, expect, mock, test } from 'bun:test';
import type { InboxNotification } from '@kortix/sdk';
import { renderToStaticMarkup } from 'react-dom/server';
import { NO_INBOX_FILTERS } from '@kortix/shared/notification-inbox';
import type { InboxOutcome, InboxRowProps } from './inbox-row';
import type { NotificationInboxViewProps } from './notification-inbox';

// A picture reads its artifact from the API: its address is enough here.
mock.module('../../artifacts/artifact-session', () => ({ ArtifactGalleryThumb: ({ url }: { url: string }) => <i data-picture={url} /> }));
const { InboxRow } = await import('./inbox-row');
const { NotificationInboxView } = await import('./notification-inbox');

/** The Inbox page's props-only half, rendered statically (KRTX-1742). */

const unread: InboxNotification = {
  id: '0192f0c4-0000-7000-8000-000000000001',
  kind: 'question',
  title: 'Release notes',
  body: 'Continue with the changelog?',
  project_id: 'p1',
  project_name: 'Website',
  session_id: 'ses-b',
  trigger_slug: null,
  actor_user_id: null,
  url: '/projects/p1/sessions/ses-b?notification=0192f0c4-0000-7000-8000-000000000001',
  read: false,
  created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
};
const read: InboxNotification = {
  ...unread,
  id: '0192f0c4-0000-7000-8000-000000000002',
  kind: 'automation_failed',
  title: 'Nightly report',
  body: '',
  session_id: null,
  trigger_slug: 'nightly-report',
  url: '/projects/p1/admin/triggers?notification=0192f0c4-0000-7000-8000-000000000002',
  read: true,
};
const done: InboxNotification = {
  ...unread,
  id: '0192f0c4-0000-7000-8000-000000000003',
  kind: 'turn_done',
  title: 'Weekly digest',
  body: '',
  session_id: 'ses-c',
  url: '/projects/p1/sessions/ses-c?notification=0192f0c4-0000-7000-8000-000000000003',
};

const work = (id: string): InboxOutcome => ({ artifact_id: id, project_id: 'p1', title: `Work ${id}`, type: 'doc', kind: 'doc', entry: 'index.md' });
/** The session of the finished turn made `outcomes`; the others made nothing. */
const withOutcomes = (...outcomes: InboxOutcome[]) =>
  function Row(props: InboxRowProps) {
    return <InboxRow {...props} outcomes={props.item.lead.session_id === 'ses-c' ? outcomes : []} />;
  };

function render(overrides: Partial<NotificationInboxViewProps> = {}) {
  return renderToStaticMarkup(
    <NotificationInboxView
      rows={[unread, read, done]}
      state="ready"
      unreadCount={2}
      filters={NO_INBOX_FILTERS}
      order="newest"
      group="status"
      onFilters={() => {}}
      onOrder={() => {}}
      onGroup={() => {}}
      onClearFilters={() => {}}
      older="none"
      onOlder={() => {}}
      prompt={null}
      settings={{ href: '/settings/sessions' }}
      Row={withOutcomes()}
      onOpenItem={() => {}}
      onOpenOutcome={() => {}}
      onMarkAllRead={() => {}}
      onRetry={() => {}}
      onTurnOn={() => {}}
      onDismissPrompt={() => {}}
      {...overrides}
    />,
  );
}

const headings = (html: string) => [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''));

describe('NotificationInboxView', () => {
  test('inside a project the page header holds the title', () => {
    const out = render();
    expect([...out.matchAll(/<h1[^>]*>Inbox<\/h1>/g)]).toHaveLength(1);
    expect(out).toContain('kx-titlebar-row');
  });

  test('outside a project the host header leads and the column carries the title', () => {
    const out = render({ header: <div data-testid="account-top-bar" /> });
    expect(out.indexOf('data-testid="account-top-bar"')).toBeLessThan(out.indexOf('>Inbox</h1>'));
    expect([...out.matchAll(/<h1[^>]*>Inbox<\/h1>/g)]).toHaveLength(1);
    expect(out).not.toContain('kx-titlebar-row');
  });

  test('what waits on the person stands first, or the list is grouped by workspace, or not at all', () => {
    expect(headings(render())).toEqual(['Needs you2', 'Updates1']);
    const rows = [unread, { ...done, project_id: 'p2', project_name: 'Shop' }];
    expect(headings(render({ rows, group: 'workspace' }))).toEqual(['Website1', 'Shop1']);
    expect(headings(render({ group: 'none' }))).toEqual([]);
  });

  test('a row shows its subject, its detail, its workspace, its kind and its age', () => {
    const out = render();
    expect(out).toContain('>Release notes<');
    expect(out).toContain('>Continue with the changelog?<');
    expect(out).toContain('>Question<');
    expect(out).toContain('>Website<');
    expect(out).toContain('5m ago');
    expect(out).toContain('>Failure alert<');
  });

  test('a row links to its subject without the read marker: the click marks it read', () => {
    const out = render();
    expect(out).toContain('href="/projects/p1/sessions/ses-b"');
    expect(out).toContain('href="/projects/p1/admin/triggers"');
    expect(out).not.toContain('notification=');
  });

  test('an unread row says so to a screen reader and draws no dot', () => {
    const out = render();
    expect([...out.matchAll(/data-unread=""/g)]).toHaveLength(2);
    expect([...out.matchAll(/, Unread</g)]).toHaveLength(2);
    expect(out).not.toContain('bg-kortix-blue');
  });

  test('a row with no title, and a kind this client does not know, still read as words', () => {
    const blank = { ...done, title: '  ' };
    const fresh = { ...done, id: 'x', session_id: 'ses-x', kind: 'brand_new' as InboxNotification['kind'], title: '' };
    const out = render({ rows: [blank, fresh] });
    expect([...out.matchAll(/Turn finished/g)]).toHaveLength(2);
    expect(out).toContain('>Notifications<');
    expect(out).not.toContain('notifications.kind');
  });

  test('one piece of work is its picture and a link to it; no work leaves no empty box', () => {
    const out = render({ Row: withOutcomes(work('a1')) });
    expect(out).toContain('href="/workspaces/p1/artifacts/a1"');
    expect([...out.matchAll(/data-picture/g)]).toHaveLength(1);
    expect(out).not.toContain('inbox-outcomes');
    expect(render()).not.toContain('data-picture');
  });

  test('several pieces of work are one closed stack with their number', () => {
    const out = render({ Row: withOutcomes(work('a1'), work('a2'), work('a3')) });
    expect(out).toContain('aria-label="3 artifacts"');
    expect(out).toContain('aria-expanded="false"');
    // Only the front one is drawn; the list is not on the page yet.
    expect([...out.matchAll(/data-picture/g)]).toHaveLength(1);
    expect(out).not.toContain('Work a2');
  });

  test('a filter that keeps nothing says so and can be cleared; while older rows load it does not', () => {
    const filters = { ...NO_INBOX_FILTERS, types: ['shared' as const] };
    const out = render({ filters });
    expect(out).toContain('Nothing matches');
    expect(out).toContain('Clear filters');
    expect(out).not.toContain('Release notes');
    expect(render({ filters, older: 'loading' })).not.toContain('Nothing matches');
  });

  test('"Mark all as read" shows only while something is unread', () => {
    expect(render()).toContain('aria-label="Mark all as read"');
    expect(render({ unreadCount: 0, rows: [read] })).not.toContain('Mark all as read');
  });

  test('older rows are one click away while there are any', () => {
    expect(render()).not.toContain('Show older');
    expect(render({ older: 'more' })).toContain('Show older');
  });

  test('an empty inbox is the empty state: one title, one sentence', () => {
    const out = render({ rows: [], unreadCount: 0 });
    expect(out).toContain('Notifications will show up here');
    expect(out).toContain('Kortix notifies you when a session finishes');
    expect(out).not.toContain('href="/projects/');
  });

  test('a failed load says so and offers to try again', () => {
    const out = render({ state: 'error', rows: [] });
    expect(out).toContain('Could not load notifications');
    expect(out).toContain('Try again');
  });

  test('while loading no row and no empty state render', () => {
    const out = render({ state: 'loading', rows: [] });
    expect(out).toContain('animate-pulse');
    expect(out).not.toContain('Notifications will show up here');
  });

  test('the offer to turn browser notifications on shows when it applies, and can be dismissed', () => {
    expect(render()).not.toContain('Turn on');
    const out = render({ prompt: 'Get notified when Kortix is closed' });
    expect(out).toContain('Get notified when Kortix is closed');
    expect(out).toContain('>Turn on<');
    expect(out).toContain('aria-label="Dismiss"');
  });

  test('the settings control is a link outside a project and opens the overlay inside one', () => {
    expect(render()).toContain('href="/settings/sessions"');
    const overlay = render({ settings: { onOpen: () => {} } });
    expect(overlay).toContain('aria-label="Notification settings"');
    expect(overlay).not.toContain('href="/settings/sessions"');
  });
});
