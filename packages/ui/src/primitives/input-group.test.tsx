import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { UiProvider } from '../providers/ui-provider';
import { InputGroupSearchClear } from './input-group';

test('the search clear button reads its name from the host, a call site can override it', () => {
  const german = (node: React.ReactNode) =>
    renderToStaticMarkup(<UiProvider strings={{ clear: 'Leeren' }}>{node}</UiProvider>);
  expect(german(<InputGroupSearchClear />)).toContain('aria-label="Leeren"');
  expect(german(<InputGroupSearchClear aria-label="Auswahl aufheben" />)).toContain('aria-label="Auswahl aufheben"');
  expect(renderToStaticMarkup(<InputGroupSearchClear />)).toContain('aria-label="Clear"');
});
