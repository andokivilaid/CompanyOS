import { describe, expect, test } from 'bun:test';

import {
  matchesAgentFilter,
  parseSessionsUrlState,
  patchSessionsUrlSearch,
} from './sessions-url-state';

describe('sessions-url-state', () => {
  test('keeps commas inside individual labels on shared links', () => {
    const labels = ['Sales, EMEA', 'Research'];
    const query = patchSessionsUrlSearch('label=old', { labels });
    expect(parseSessionsUrlState(new URLSearchParams(query)).labels).toEqual(labels);
  });

  test('parses defaults from empty query params', () => {
    expect(parseSessionsUrlState(new URLSearchParams())).toEqual({
      layout: 'list',
      tab: 'all',
      q: '',
      statuses: [],
      sources: [],
      owners: [],
      access: [],
      labels: [],
      agent: null,
      boardState: null,
    });
  });

  test('supports legacy ?view=archived and ?view=deleted links alongside ?tab=', () => {
    expect(parseSessionsUrlState(new URLSearchParams('view=archived')).tab).toBe('archived');
    expect(parseSessionsUrlState(new URLSearchParams('view=deleted')).tab).toBe('deleted');
    expect(parseSessionsUrlState(new URLSearchParams('tab=me&q=285b699b&source=email,slack'))).toMatchObject({
      layout: 'list',
      tab: 'me',
      q: '285b699b',
      sources: ['email', 'slack'],
    });
  });

  test('patches URL params cleanly while preserving unrelated params', () => {
    const next = patchSessionsUrlSearch('foo=1&view=archived', {
      tab: 'others',
      q: 'pricing',
      sources: ['email'],
      agent: 'product-designer',
    });
    const params = new URLSearchParams(next);
    expect(params.get('foo')).toBe('1');
    expect(params.get('view')).toBeNull();
    expect(params.get('tab')).toBe('others');
    expect(params.get('q')).toBe('pricing');
    expect(params.get('source')).toBe('email');
    expect(params.get('agent')).toBe('product-designer');

    const cleared = patchSessionsUrlSearch(next, {
      tab: 'all',
      q: '',
      sources: [],
      agent: null,
    });
    expect(cleared).toBe('foo=1');
  });

  test('old My Kortix links and sessions use the current agent filter', () => {
    expect(parseSessionsUrlState(new URLSearchParams('agent=meta')).agent).toBe('mykortix');
    expect(matchesAgentFilter({ agent_name: 'meta', agent_handle: null }, 'mykortix')).toBe(true);
    expect(matchesAgentFilter({ agent_name: 'mykortix', agent_handle: null }, 'meta')).toBe(true);
    expect(matchesAgentFilter({ agent_name: 'kortix', agent_handle: null }, 'mykortix')).toBe(false);
  });

  test('matchesAgentFilter checks both agent_name and agent_handle case-insensitively', () => {
    expect(matchesAgentFilter({ agent_name: 'product-designer', agent_handle: null }, 'Product-Designer')).toBe(true);
    expect(matchesAgentFilter({ agent_name: 'kortix', agent_handle: 'reviewer' }, 'reviewer')).toBe(true);
    expect(matchesAgentFilter({ agent_name: 'kortix', agent_handle: null }, 'product-designer')).toBe(false);
    expect(matchesAgentFilter({ agent_name: 'kortix', agent_handle: null }, null)).toBe(true);
  });
});
