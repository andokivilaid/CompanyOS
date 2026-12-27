import { UnifiedMarkdown } from '@kortix/ui/markdown';
import { UiProvider } from '@kortix/ui/providers/ui-provider';
import { expect, test } from 'bun:test';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { homeCatalog } from './home-catalog';

test('Computer shows translated Markdown before and during code output', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={homeCatalog()} timeZone="UTC">
      <UiProvider i18n={{ useTranslations }}>
        <UnifiedMarkdown content="" trust="agent" isStreaming />
        <UnifiedMarkdown content={"```ts\nconst status = 200;\n```"} trust="trusted" />
      </UiProvider>
    </NextIntlClientProvider>,
  );
  expect(html).toContain('>No content<');
  expect(html).toContain('aria-label="Copy code"');
});
