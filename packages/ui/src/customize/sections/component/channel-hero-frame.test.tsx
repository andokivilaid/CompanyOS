import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import en from '../../../../../../apps/web/translations/en.json';
import { IntlTestProvider as NextIntlClientProvider } from '../../../test-utils/intl';
import { stripTags } from '../../../test-utils/strip-tags';
import type { ChannelDeliveryOutcome } from '@kortix/sdk';
import { ChannelDeliveryFailure } from './channel-delivery-failure';
import { ChannelHeroLayoutProvider } from './channel-hero-frame';
import { ChannelRow } from './channel-row';

/**
 * A Kortix channel's own page draws its row as a hero: the pitch and the
 * connect action when it is not connected, and "Connected · <what>" with the
 * row's own manage actions when it is. In a list it stays a row.
 */
function render(node: React.ReactNode, hero: boolean): string {
  const tree = hero ? <ChannelHeroLayoutProvider>{node}</ChannelHeroLayoutProvider> : node;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      {tree}
    </NextIntlClientProvider>,
  );
}

const row = (connected: boolean, failure?: ChannelDeliveryOutcome | null) => (
  <ChannelRow
    app="telegram"
    name="Telegram"
    connected={connected}
    failure={failure}
    detail={connected ? '@acme_bot' : null}
    pitch="Message the agent from Telegram."
    actions={<button type="button">{connected ? 'Disconnect' : 'Connect'}</button>}
    hero={{ title: 'Bring your agent to Telegram', connectedTitle: 'Your agent is in Telegram', preview: <p>mock chat</p> }}
  />
);

describe('a channel drawn as its page hero', () => {
  test('not connected: the pitch title, the lede and the connect action, with the preview', () => {
    const text = stripTags(render(row(false), true));
    expect(text).toContain('Bring your agent to Telegram');
    expect(text).toContain('Message the agent from Telegram.');
    expect(text).toContain('Connect');
    expect(text).toContain('mock chat');
    expect(text).not.toContain('Connected');
  });

  test('connected: the connected title, "Connected · <what>" and the manage actions', () => {
    const text = stripTags(render(row(true), true));
    expect(text).toContain('Your agent is in Telegram');
    expect(text).toContain('Connected');
    expect(text).toContain('@acme_bot');
    expect(text).toContain('Disconnect');
  });

  test('in the Channels list it stays a row', () => {
    const html = render(row(true), false);
    expect(html.startsWith('<li')).toBe(true);
    expect(stripTags(html)).not.toContain('Your agent is in Telegram');
  });
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const failing = (count: number, message: string | null = 'The workspace has no credits left.'): ChannelDeliveryOutcome => ({
  failing_since: minutesAgo(30),
  failure_count: count,
  last_failure_at: minutesAgo(5),
  last_failure_code: 'billing',
  last_failure_message: message,
  last_success_at: minutesAgo(600),
});
const recovered: ChannelDeliveryOutcome = { ...failing(0), failing_since: null, last_success_at: minutesAgo(1) };

/**
 * A channel whose messages start no session says so where it is shown: how
 * many failed, when the last did, and why. A closed streak shows nothing.
 */
describe('a failing channel', () => {
  test('its hero adds the failure under the connected line: count, last time and the reason', () => {
    const text = stripTags(render(row(true, failing(3)), true));
    expect(text).toContain('Connected');
    expect(text).toMatch(/3 messages failed, the last 5\s?m(in\.)? ago/);
    expect(text).toContain('The workspace has no credits left.');
  });

  test('one failed message reads in the singular', () => {
    expect(stripTags(render(row(true, failing(1)), true))).toMatch(/A message failed 5\s?m(in\.)? ago/);
  });

  test('in the Channels list the row carries the same line', () => {
    const text = stripTags(render(row(true, failing(2)), false));
    expect(text).toMatch(/2 messages failed/);
    expect(text).toContain('The workspace has no credits left.');
  });

  test('a closed streak, no outcome, or a channel not connected shows no failure', () => {
    for (const html of [render(row(true, recovered), true), render(row(true, null), true), render(row(false, failing(3)), true)]) {
      expect(stripTags(html)).not.toContain('failed');
    }
  });

  test('an email inbox counts emails and names its address when the surface shows several', () => {
    const text = stripTags(
      renderToStaticMarkup(
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <ChannelDeliveryFailure outcome={failing(4, null)} unit="email" subject="support@example.test" />
        </NextIntlClientProvider>,
      ),
    );
    expect(text).toMatch(/^support@example\.test · 4 emails failed, the last 5\s?m(in\.)? ago$/);
  });
});
