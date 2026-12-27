import { describe, expect, spyOn, test } from 'bun:test';

import { proposedUsername, toggleCapability } from './agent-identity';

describe('toggleCapability', () => {
  test('adds and removes, kept in BOT_CAPABILITIES order', () => {
    expect(toggleCapability(['browser', 'vault'], 'payments', true)).toEqual(['vault', 'payments', 'browser']);
    expect(toggleCapability(['vault', 'browser'], 'vault', false)).toEqual(['browser']);
    expect(toggleCapability([], 'payments', false)).toEqual([]);
  });
});

describe('proposedUsername', () => {
  test("the agent's name and four digits, with only what an address takes", () => {
    expect(proposedUsername('Sales Helper!', 42)).toBe('sales-helper-0042');
    expect(proposedUsername('スカウト', 4720)).toBe('agent-4720');
    expect(proposedUsername('a'.repeat(80), 1).length).toBeLessThanOrEqual(35);
  });
  test('draws the digits from Web Crypto, and draws again when the value has more than four', () => {
    const draws = [10_000, 0x3fff, 9_999, 0, 0x4000 + 42];
    const random = spyOn(crypto, 'getRandomValues').mockImplementation(<T>(array: T) => {
      if (array instanceof Uint16Array) array[0] = draws.shift() ?? 0;
      return array;
    });
    try {
      expect(proposedUsername('Scout')).toBe('scout-9999');
      expect(proposedUsername('Scout')).toBe('scout-0000');
      expect(proposedUsername('Scout')).toBe('scout-0042');
      expect(random).toHaveBeenCalledTimes(5);
    } finally {
      random.mockRestore();
    }
    expect(proposedUsername('Scout')).toMatch(/^scout-\d{4}$/);
  });
});

describe('ContactRow: logo, name, state, one action', () => {
  const row = async (value: string | null | undefined) => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ContactRow } = await import('./agent-identity');
    return renderToStaticMarkup(createElement(ContactRow, { platform: 'email', value }, createElement('button', null, 'Set up')));
  };
  test('not set up says so and offers the action', async () => {
    const markup = await row(null);
    expect(markup).toContain('Not set up');
    expect(markup.match(/<button/g)?.length).toBe(1);
  });
  test('set up shows the address', async () => {
    const markup = await row('scout@example.com');
    expect(markup).toContain('scout@example.com');
    expect(markup).not.toContain('Not set up');
  });
  test('loading claims nothing and offers nothing', async () => {
    const markup = await row(undefined);
    expect(markup).not.toContain('Not set up');
    expect(markup).not.toContain('<button');
  });
});

describe('Identity with `kortix_v2_ux` on', () => {
  test('a logo row: icon slot, then the label with its state under it, the control last', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ContactRow } = await import('./agent-identity');
    const markup = renderToStaticMarkup(createElement(ContactRow, { platform: 'telegram', value: '@helper' }, createElement('button', null, 'x')));
    const at = ['<svg', 'Telegram', '@helper', '<button'].map((part) => markup.indexOf(part));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
  test('holds email, phone and every chat app the Channels row had', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AgentIdentity } = await import('./agent-identity');
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(AgentIdentity, { projectId: 'synthetic-project', agentName: 'scout', agentLabel: 'Scout', simple: true, onOpenChannels: () => {} }),
      ),
    );
    // Email and phone too, with their workspace channels off.
    for (const platform of ['email', 'phone', 'slack', 'teams', 'telegram', 'discord']) expect(markup).toContain(`agent-identity-${platform}`);
  });
});

describe('the folder row: the switch alone in the control slot', () => {
  test('"Open folder" is a text link in the description, not a button beside the switch', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AgentFolderRows } = await import('./agent-identity');
    const bot = { bot_id: 'scout', drive_enabled: true, drive_path: '/Agents/scout' } as never;
    const render = (simple: boolean) =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(AgentFolderRows, { projectId: 'synthetic-project', bot, simple })),
      );
    // Simple or not (#14747): one control in the row, the switch. The link sits in the description with the path.
    for (const simple of [false, true]) {
      const markup = render(simple);
      expect(markup.match(/role="switch"/g)?.length).toBe(1);
      expect(markup).not.toContain('data-slot="button"');
      expect(markup).toMatch(/<a [^>]*data-testid="agent-folder-open"/);
      expect(markup).toContain('/Agents/scout');
    }
  });
});
