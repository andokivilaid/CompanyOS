import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { GivenRow } from './agent-connections';
import type { ConnectionRow } from './use-agent-connections';

const row = (over: Partial<ConnectionRow>): ConnectionRow =>
  ({ key: 'k', agent: 'scout', slug: 'mail', connectorName: 'Mail', label: 'Team inbox', identity: null, builtIn: false, isDefault: true, siblings: 0, reach: 'shared', level: 'read', policySet: null, ...over }) as ConnectionRow;

const render = (over: Partial<ConnectionRow>, props: { simple?: boolean; canEdit?: boolean }) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <GivenRow
        projectId="synthetic-project"
        row={row(over)}
        leading={<i />}
        title="Mail"
        secondary="Team inbox"
        kortixHref="/kortix-row"
        canEdit={props.canEdit ?? true}
        simple={props.simple}
        saving={null}
        onPick={() => {}}
        onCustomize={() => {}}
        onDefault={() => {}}
        onRemove={() => {}}
      />
    </QueryClientProvider>,
  );
const MENU = /<button[^>]*aria-label="[^"]*Team inbox"[^>]*aria-haspopup="menu"|<button[^>]*aria-haspopup="menu"[^>]*aria-label="[^"]*Team inbox"/;

describe('a connection row’s gear (`simple`)', () => {
  test('several actions: the gear opens the menu', () => {
    expect(render({}, { simple: true })).toMatch(MENU);
  });
  test('one action: the gear is that link, with no menu', () => {
    const reader = render({}, { simple: true, canEdit: false });
    expect(reader).toMatch(/<a [^>]*aria-label="[^"]*Mail"/);
    const kortix = render({ slug: 'kortix', builtIn: true }, { simple: true });
    expect(kortix).toMatch(/<a [^>]*aria-label=[^>]*href="\/kortix-row"|<a [^>]*href="\/kortix-row"[^>]*aria-label=/);
    expect(kortix).not.toContain('aria-haspopup="menu"');
  });
  test('elsewhere a reader still gets the menu', () => {
    expect(render({}, { canEdit: false })).toMatch(MENU);
  });
});
