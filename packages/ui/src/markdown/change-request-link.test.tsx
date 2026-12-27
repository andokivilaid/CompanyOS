import { expect, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { changeRequestReviewPath, changeRequestSessionPath } from '@kortix/shared/change-request-links';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { changeRequestKeys } from '../internal/lib/change-request-keys';
import { SessionIdsProvider } from '../providers/session-ids';
import { IntlTestProvider } from '../test-utils/intl';
import { isChangeRequestLink, parseChangeRequestLink } from './change-request-link';
import { MarkdownLink } from './unified-markdown';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const sid = '00000000-0000-4000-8000-000000000003';
const crId = 'cccccccc-0000-4000-8000-000000000004';
const sessionPath = changeRequestSessionPath(pid, sid, crId);
const reviewPath = changeRequestReviewPath(pid, crId);
const cr = {
  cr_id: crId,
  project_id: pid,
  number: 7,
  title: 'Add the launch page',
  description: '',
  status: 'open',
  metadata: {},
  created_at: '2026-11-14T00:00:00Z',
  updated_at: '2026-11-14T00:00:00Z',
};

function render(href: string, label: string, { flag = true, known = true } = {}) {
  const client = new QueryClient();
  client.setQueryData(qk.project.summary(pid), { project_id: pid, experimental: { kortix_v2_ux: flag } });
  if (known) client.setQueryData(changeRequestKeys.detail(pid, crId), { change_request: cr });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlTestProvider locale="en" onError={() => {}}>
        <SessionIdsProvider projectId={pid}>
          <MarkdownLink href={href}>{label}</MarkdownLink>
        </SessionIdsProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return html;
}

const text = (html: string) => html.replace(/<[^>]+>/g, '');

test('both addresses of a change request name it, and other Kortix links do not', () => {
  for (const href of [sessionPath, reviewPath, `https://dev.kortix.com${sessionPath}`, `/de${reviewPath}`]) {
    expect(parseChangeRequestLink(href)).toEqual({ projectId: pid, crId });
  }
  for (const href of [
    `/workspaces/${pid}/sessions/${sid}`,
    `/workspaces/${pid}/sessions/${sid}?cr=nope`,
    `/workspaces/${pid}/review`,
    `/workspaces/${pid}/review?id=question%3A1`,
    `https://example.com${reviewPath}`,
    `https://example.com${sessionPath}`,
  ]) {
    expect(isChangeRequestLink(href)).toBe(false);
  }
});

test('a change request link has the ink of the text and its own card, not a session link', () => {
  for (const href of [sessionPath, reviewPath]) {
    const html = render(href, 'Open CR #7');
    expect(text(html)).toBe('Open CR #7');
    expect(html).toContain('text-foreground');
    expect(html).not.toContain('decoration-dotted');
    expect(html).toContain('data-slot="hover-card-trigger"');
    expect(html).toContain('<svg');
  }
});

test('a bare address reads as the request, and it keeps its glyph while it loads', () => {
  expect(text(render(sessionPath, sessionPath))).toBe('Add the launch page #7');
  const loading = render(sessionPath, 'Open CR #7', { known: false });
  expect(loading).toContain('<svg');
  expect(loading).not.toContain('hover-card-trigger');
});

test('with the flag off the link stays a plain link', () => {
  const html = render(sessionPath, 'Open CR #7', { flag: false });
  expect(html).not.toContain('<svg');
  expect(html).not.toContain('hover-card-trigger');
});
