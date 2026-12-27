'use client';

import { createContext, useCallback, useContext, useState } from 'react';

import { track } from '@/lib/track';

import { DemoQualifierModal } from './lazy-demo-qualifier-modal';

const CAL_NAMESPACE = 'kortix-demo';

const DEFAULT_SOURCE = 'request-demo';

interface OpenDemoOptions {
  /** Where the modal was opened from — recorded on the lead + the notification
   *  email so we can see which surface drove the request (e.g. 'accounts-audit'). */
  source?: string;
}

const RequestDemoContext = createContext<(opts?: OpenDemoOptions) => void>(() => {});

/** Open the global "Request demo" qualifier modal from anywhere in the app.
 *  Mounted once in the root layout, so every authenticated and public surface
 *  can call this without wiring up its own provider. */
export function useRequestDemo() {
  return useContext(RequestDemoContext);
}

export function RequestDemoProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<string>();
  const openDemo = useCallback((opts?: OpenDemoOptions) => {
    const source = opts?.source || DEFAULT_SOURCE;
    setSource(source);
    setOpen(true);
    track('demo_opened', { source, location: window.location.pathname });
  }, []);

  return (
    <RequestDemoContext.Provider value={openDemo}>
      {children}
      {source && <DemoQualifierModal
        key={source}
        open={open}
        onOpenChange={setOpen}
        calNamespace={CAL_NAMESPACE}
        source={source}
      />}
    </RequestDemoContext.Provider>
  );
}
