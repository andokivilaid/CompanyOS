import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { sessionLogOfV1Rows } from '@kortix/sdk';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { UserMessage } from './user-message';

// Synthetic values only. The texts are what the API writes; its own test pins the two together
// (`apps/api/src/connectors/approval-notice-text.test.ts`).

type V1Row = Parameters<typeof sessionLogOfV1Rows>[2][number];
const logOf = (text: string) =>
  sessionLogOfV1Rows('session-1', 'ses_runtime', [
    { info: { id: 'm1', role: 'user', time: { created: 1_700_000_000_000 } }, parts: [{ id: 'p1', messageID: 'm1', type: 'text', text }] } as V1Row,
  ]).threads[0]!.messages[0]!;

function render(text: string) {
  const errors: unknown[] = [];
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider locale="en" fallback={false} onError={(error) => errors.push(error)}>
        <UserMessage message={logOf(text)} sessionId="session-1" ownsPlan={false} onRewind={() => {}} />
      </IntlTestProvider>
    </QueryClientProvider>,
  );
  expect(errors).toEqual([]);
  return { html, text: html.replace(/<[^>]*>/g, ' ').replaceAll('&#x27;', "'").replace(/\s+/g, ' ').trim() };
}

const ASKED =
  '\nThis session asked for it at 2026-01-02 03:04:05 UTC, in a tool call or from a program it ran (such as a script that runs the kortix CLI). Arguments: {"query":"synthetic"}';
const PERMISSION_FAILURE =
  'upstream_502: {"provider":"composio","requestId":"log_synthetic","result":{"http_error":"403 Client Error: Forbidden for url: https://mail.example.test/filters","message":"{\\n \\"error\\": {\\n \\"code\\": 403,\\n \\"message\\": \\"Request had insufficient authentication scopes.\\"';

describe('an approval outcome in the thread', () => {
  test('a connector permission failure is one plain-language row, never the raw response', () => {
    const { html, text } = render(
      `Your approved call gmail.create_filter ran, but failed: ${PERMISSION_FAILURE}. Check its effect before you repeat it.${ASKED}`,
    );
    expect(html).toContain('data-approval-state="failed"');
    expect(text).toContain('(Gmail) Create Filter');
    expect(text).toContain('Failed');
    expect(text).toContain("The connected account doesn't have permission to do this.");
    for (const raw of ['upstream_502', 'log_synthetic', 'composio', 'http_error', 'Check its effect', 'Arguments', '{']) expect(html).not.toContain(raw);
  });

  test('approved but not run, succeeded, failed and denied each say their own state', () => {
    const states = [
      ['approved', 'Approved, not run yet', `Your pending approval to run gmail.create_filter was approved. It has not run yet: repeat the exact same call now (same arguments and account), and it runs once. The approval lapses 30 minutes after the decision.${ASKED}`],
      ['succeeded', 'Succeeded', `Your approved call gmail.create_filter ran once. Do not repeat it.${ASKED}\nResult:\n{"id":"synthetic-result"}`],
      ['failed', 'Failed', `Your approved call gmail.create_filter ran, but failed: unknown error. Check its effect before you repeat it.${ASKED}`],
      ['denied', 'Denied', `Your request to run gmail.create_filter was denied — continue without it.${ASKED}`],
    ] as const;
    for (const [state, label, prompt] of states) {
      const { html, text } = render(prompt);
      expect(html).toContain(`data-approval-state="${state}"`);
      expect(text).toContain(label);
      expect(html).not.toContain('synthetic');
      for (const [, other] of states) if (other !== label) expect(text).not.toContain(other);
    }
  });

  test("the approver's own note stays readable, and the row offers no edit of the platform's text", () => {
    const { html, text } = render(
      `Your request to run gmail.create_filter was denied.${ASKED}\n\nMessage from the approver:\nUse the shared mailbox instead.\nThanks.`,
    );
    expect(text).toContain('Use the shared mailbox instead. Thanks.');
    expect(text).not.toContain('Message from the approver');
    expect(html).not.toContain('Edit');
  });

  test('a person who writes about an approval keeps their bubble', () => {
    const { html, text } = render('Your approved call was a good idea, but failed');
    expect(html).not.toContain('data-approval-state');
    expect(text).toContain('Your approved call was a good idea, but failed');
  });
});
