'use client';

/** /debug/chrome-connect: the real Kortix in Chrome empty page, in every state and language (`?state=`, `?lang=`, `?bare=1`). */
import { NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { useEffect, useState } from 'react';

import { loadClientCatalog } from '@/i18n/client-catalog';
import type { Locale } from '@/i18n/config';

import { SettingsTabHeader } from '../../../../../../../../packages/ui/src/customize/settings/settings-tab-header';
import { ChromeNextStep, type ChromeConnectState } from '../../../../../../../../packages/ui/src/internal/chrome/chrome-connect';
import { ChromeMock } from '../../../../../../../../packages/ui/src/internal/chrome/chrome-mock';

const STATES = {
  open: { environment: 'unsupported' },
  openStore: { environment: 'unsupported', storeOpened: true },
  checking: { checking: true },
  install: {},
  store: { storeOpened: true },
  connect: { installed: true },
  connecting: { installed: true, connect: { isPending: true, mutate: () => {} } },
} as const;
type State = keyof typeof STATES;

export default function Page() {
  const [state, setState] = useState<State>('install');
  const [bare, setBare] = useState(false);
  const [run, setRun] = useState(0);
  const [intl, setIntl] = useState<{ locale: Locale; messages: AbstractIntlMessages }>();
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    setState((query.get('state') as State) ?? 'install');
    setBare(query.has('bare'));
    const show = async (lang: Locale, next?: State) => {
      setIntl({ locale: lang, messages: (await loadClientCatalog(lang)) as AbstractIntlMessages });
      if (next) setState(next);
      setRun((value) => value + 1);
    };
    (window as unknown as { show: typeof show }).show = show;
    void show((query.get('lang') as Locale) ?? 'en');
  }, []);
  const value = {
    environment: 'supported', checking: false, installed: false, signedIn: false, connected: undefined,
    storeOpened: false, openStore: () => setState('store'), connect: { isPending: false, mutate: () => setState('connecting') },
    ...STATES[state],
  } as unknown as ChromeConnectState;
  if (!intl) return null;
  return (
    <NextIntlClientProvider {...intl}>
    <main className="bg-background min-h-dvh p-4 sm:p-8" data-ready={`${intl.locale}-${state}`}>
      <div className="mx-auto w-full max-w-2xl space-y-5" data-pane>
        <SettingsTabHeader tab="chrome" hideDescription actionInTabs />
        <ChromeMock key={run} />
        <ChromeNextStep state={value} />
      </div>
      {bare ? null : (
        <div className="bg-muted fixed inset-x-0 bottom-4 mx-auto flex w-fit gap-1 rounded-full p-1 text-xs">
          {(Object.keys(STATES) as State[]).map((name) => (
            <button key={name} type="button" onClick={() => setState(name)}
              className={name === state ? 'bg-background rounded-full px-3 py-1' : 'px-3 py-1'}>{name}</button>
          ))}
        </div>
      )}
    </main>
    </NextIntlClientProvider>
  );
}
