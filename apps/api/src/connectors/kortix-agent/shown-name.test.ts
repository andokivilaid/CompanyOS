/** The name a Kortix agent connector shows: its current title over an install's earlier one, never over a person's. */
import { expect, test } from 'bun:test';
import { kortixAgentMcpUrl, shownConnectorName } from './host';

const browser = (name: string) => ({ name, providerType: 'mcp', config: { url: kortixAgentMcpUrl('browser') } });

test('the Agent browser installed as "Browser", or with no name, shows "Agent browser"', () => {
  expect(shownConnectorName(browser('Browser'))).toBe('Agent browser');
  expect(shownConnectorName(browser(' Browser '))).toBe('Agent browser');
  expect(shownConnectorName(browser(''))).toBe('Agent browser');
  expect(shownConnectorName(browser('Agent browser'))).toBe('Agent browser');
});

test('a name a person gave it stays, and any other connector keeps its stored name', () => {
  expect(shownConnectorName(browser('Research browser'))).toBe('Research browser');
  expect(shownConnectorName({ name: 'Browser', providerType: 'mcp', config: { url: 'https://mcp.example.test/browser' } })).toBe('Browser');
  expect(shownConnectorName({ name: 'Browser', providerType: 'http', config: { baseUrl: 'https://api.example.test' } })).toBe('Browser');
  expect(shownConnectorName({ name: 'My vault', providerType: 'mcp', config: { url: kortixAgentMcpUrl('vault') } })).toBe('My vault');
});
