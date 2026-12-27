import { expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import ErrorPage from '../app/[locale]/error';
import { homeCatalog } from './home-catalog';

test('home translates every string of the error page without the test English fallback', () => {
  const errors: string[] = [];
  const html = renderToStaticMarkup(
    <NextIntlClientProvider
      locale="en"
      messages={homeCatalog()}
      timeZone="UTC"
      onError={(error) => errors.push(error.message)}
    >
      <ErrorPage error={new Error('synthetic crash')} reset={() => {}} />
    </NextIntlClientProvider>,
  );
  // The test adapter can fill missing strings after next-intl reports them.
  expect(errors).toEqual([]);
  expect(html).toContain('>Something went wrong</h1>');
  expect(html).toContain('>Home</a>');
  expect(html).toContain('>Try again</button>');
});
