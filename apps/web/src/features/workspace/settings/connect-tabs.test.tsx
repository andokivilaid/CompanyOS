import { beforeAll, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { CLIENTS, mcpUrl } from '@kortix/ui/internal/layout/connect-mcp-modal';
import { getEnv } from '@/lib/env-config';

import { railItemForTab } from '@kortix/ui/customize/settings/rail';
import { preloadSettingsTab, SettingsTabPane } from './settings-tab-pane';
import { parseSettingsTab } from '@kortix/ui/customize/settings/settings-tabs';
import { McpTab } from './tabs/mcp-tab';

/**
 * KRTX-1997: "Connect MCP" and "Connect your computer" were dialogs reachable
 * only from dismissible sidebar promos. They are settings tabs now —
 * `/settings/mcp` and `/settings/computer`.
 */

describe('Settings › Connect tabs', () => {
  beforeAll(async () => {
    await preloadSettingsTab('mcp');
  });

  test('both are routable settings tabs', () => {
    expect(parseSettingsTab('mcp')).toBe('mcp');
    expect(parseSettingsTab('computer')).toBe('computer');
  });

  test('the MCP pane renders the URL and one row per client', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsTabPane item={railItemForTab('mcp')!} projectId={undefined} accountId={undefined} />
      </QueryClientProvider>,
    );
    expect(html).toContain(mcpUrl(getEnv().BACKEND_URL));
    expect((html.match(/bg-muted flex size-9/g) ?? []).length).toBe(CLIENTS.length);
  });

  test('the MCP page renders on its own with a copy action for the URL', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <McpTab />
      </QueryClientProvider>,
    );
    expect(html).toContain(mcpUrl(getEnv().BACKEND_URL));
    expect(html).toMatch(/Copy URL|copyUrl/);
  });
});
