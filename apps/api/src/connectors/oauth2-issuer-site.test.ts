import { expect, test } from 'bun:test';

import { issuerSharesResourceSite } from './oauth2-issuer-site';

test('an issuer on the MCP server own site', () => {
  expect(issuerSharesResourceSite('https://clerk.tldraw.com', 'https://mcp.tldraw.com/mcp')).toBe(true);
  expect(issuerSharesResourceSite('https://auth.example.co.uk/', 'https://mcp.example.co.uk')).toBe(true);
  expect(issuerSharesResourceSite('https://example.com', 'https://example.com/mcp')).toBe(true);
});

test('never an issuer on another site, another tenant of a shared host, or an address', () => {
  expect(issuerSharesResourceSite('https://clerk.tldraw.com', 'https://mcp.other-site.com/mcp')).toBe(false);
  expect(issuerSharesResourceSite('https://auth.a.co.uk', 'https://mcp.b.co.uk')).toBe(false);
  expect(issuerSharesResourceSite('https://victim.vercel.app', 'https://attacker.vercel.app/mcp')).toBe(false);
  expect(issuerSharesResourceSite('https://victim.github.io', 'https://attacker.github.io/mcp')).toBe(false);
  expect(issuerSharesResourceSite('https://victim.herokuapp.com', 'https://attacker.herokuapp.com/mcp')).toBe(false);
  expect(issuerSharesResourceSite('https://10.0.0.5', 'https://10.0.0.5/mcp')).toBe(false);
  expect(issuerSharesResourceSite(undefined, 'https://mcp.tldraw.com/mcp')).toBe(false);
  expect(issuerSharesResourceSite('https://clerk.tldraw.com', undefined)).toBe(false);
});
