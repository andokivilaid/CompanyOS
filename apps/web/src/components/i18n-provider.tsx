'use client';

import { KortixUiProvider } from '@/components/kortix-ui-provider';
import { useAuth } from '@/features/providers/auth-provider';
import { loadClientCatalog, type MessageTree } from '@/i18n/client-catalog';
import { defaultLocale, locales, type Locale } from '@/i18n/config';
import { getUserLocale, LOCALE_CHANGE_EVENT } from '@/i18n/locale';
import { serverMessagesRegistry } from '@/i18n/server-registry';
import { usePathname } from 'next/navigation';
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { ReactNode, Suspense, use, useCallback, useEffect, useRef, useState } from 'react';

/**
 * Message delivery. No string ever renders from a partial catalog.
 *
 * - SSR renders against the full catalog that the RSC layer loaded
 *   (`i18n/messages.ts`). The HTML carries no messages.
 * - Browser catalogs ship as bundler chunks, cached with the app's assets.
 * - On the client, nothing hydrates until that catalog has resolved (see
 *   `I18nProvider`). Until then React keeps the server HTML, which already
 *   shows every string of the first paint. Content that appears after mount
 *   (dialogs, auth-dependent controls) therefore always renders with the full
 *   catalog.
 */

const hydrationCatalogs = new Map<Locale, Promise<MessageTree>>();

/** The catalog hydration waits for. Never rejects: a total load failure
 *  hydrates with no messages (keys render) instead of an error screen. */
function hydrationCatalog(locale: Locale): Promise<MessageTree> {
  let promise = hydrationCatalogs.get(locale);
  if (!promise) {
    promise = loadClientCatalog(locale).catch((error: unknown) => {
      console.error(`[i18n] could not load the ${locale} catalog:`, error);
      return {};
    });
    hydrationCatalogs.set(locale, promise);
  }
  return promise;
}

function serverCatalog(locale: Locale): MessageTree {
  const catalog = serverMessagesRegistry()[locale];
  if (!catalog) {
    // The root layout loads the catalog before it renders this provider.
    throw new Error(`I18nProvider: no server catalog loaded for locale "${locale}"`);
  }
  return catalog;
}

export function I18nProvider({
  children,
  initialLocale = defaultLocale,
}: {
  children: ReactNode;
  initialLocale?: Locale;
}) {
  // The catalog wait sits here, above the Suspense boundary, and no Suspense
  // boundary sits above this provider. On the client the root itself suspends:
  // React commits nothing and keeps all server HTML until the catalog loads.
  //
  // Inside the boundary the wait broke hydration. The providers above it
  // (`AuthProvider` publishing `isLoading: false`, next-themes the system
  // theme) committed first and changed their context while the boundary still
  // waited. React cannot hydrate a suspended boundary whose context changed: it
  // deleted the server HTML and rendered the page again in the browser, blank
  // until the catalog arrived (up to ~1 s on a cold load). Those providers now render before this wait
  // and start their requests during that render, beside the catalog download.
  //
  // English home already has its small catalog. A client navigation away
  // resolves the full catalog here before rendering the destination.
  const pathname = usePathname();
  const home = initialLocale === 'en' && (pathname === '/' || pathname === '/en');
  const catalog = typeof window === 'undefined'
    ? serverCatalog(initialLocale)
    : home && process.env.NEXT_PUBLIC_HOME_MESSAGES
      ? homeMessages()
      : use(hydrationCatalog(initialLocale));
  return (
    <Suspense fallback={null}>
      <CatalogProvider initialLocale={initialLocale} initialCatalog={catalog}>{children}</CatalogProvider>
    </Suspense>
  );
}

let homeCache: MessageTree | undefined;
function homeMessages(): MessageTree {
  return homeCache ??= JSON.parse(process.env.NEXT_PUBLIC_HOME_MESSAGES ?? '{}');
}

function CatalogProvider({
  children,
  initialLocale,
  initialCatalog,
}: {
  children: ReactNode;
  initialLocale: Locale;
  initialCatalog: MessageTree;
}) {
  const { user } = useAuth();
  const [locale, setLocale] = useState<Locale>(initialLocale);
  const [override, setMessages] = useState<MessageTree>();
  const localeRef = useRef(locale);

  // Keep <html lang> in sync with the active locale. Chrome offers
  // auto-translate on a page whose lang does not match its text, and its DOM
  // mutations crash React's reconciler ("insertBefore on Node").
  useEffect(() => {
    localeRef.current = locale;
    document.documentElement.lang = locale;
  }, [locale]);

  const loadTranslations = useCallback(async (targetLocale: Locale) => {
    try {
      const translations = await loadClientCatalog(targetLocale);
      setMessages(translations);
      setLocale(targetLocale);
      localeRef.current = targetLocale;
    } catch (error) {
      // Keep the current catalog: every string stays rendered.
      console.error(`Failed to load translations for ${targetLocale}:`, error);
    }
  }, []);

  // Only the profile locale can move the app away from the rendered locale.
  // Signing out returns to the locale the page rendered in.
  useEffect(() => {
    const target = getUserLocale(user) ?? initialLocale;
    if (target !== localeRef.current) void loadTranslations(target);
  }, [initialLocale, loadTranslations, user]);

  // Locale change events from the useLanguage hook.
  useEffect(() => {
    const handleLocaleChange = (e: CustomEvent<Locale>) => {
      const newLocale = e.detail;
      if (newLocale !== localeRef.current && locales.includes(newLocale)) {
        void loadTranslations(newLocale);
      }
    };

    window.addEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange);

    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange);
    };
  }, [loadTranslations]);

  return (
    <NextIntlClientProvider
      locale={locale}
      messages={(override ?? initialCatalog) as AbstractIntlMessages}
      timeZone="UTC"
    >
      <KortixUiProvider>{children}</KortixUiProvider>
    </NextIntlClientProvider>
  );
}
