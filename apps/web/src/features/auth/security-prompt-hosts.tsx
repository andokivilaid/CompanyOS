'use client';

import { MFA_REQUIRED_EVENT, SSO_REQUIRED_EVENT } from '@kortix/ui/internal/auth/mfa-pending-action';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';

const MfaStepUpPrompt = dynamic(() => import('./mfa-step-up').then((mod) => mod.MfaStepUpPrompt), {
  ssr: false,
});
const SsoRequiredPrompt = dynamic(() => import('./sso-required').then((mod) => mod.SsoRequiredPrompt), {
  ssr: false,
});

/** True from the first `type` event on the window. */
function useWindowEventSeen(type: string): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const onEvent = () => setSeen(true);
    window.addEventListener(type, onEvent);
    return () => window.removeEventListener(type, onEvent);
  }, [type]);
  return seen;
}

/**
 * The account's security prompts, on every page a signed-in request can run on.
 * The SDK dispatches the event when the API refuses a request with a coded 403;
 * the first one loads its prompt, which opens as it mounts. Mount inside
 * `BrandingProvider`: the MFA challenge shows the organization's logo.
 */
export function SecurityPromptHosts() {
  const mfa = useWindowEventSeen(MFA_REQUIRED_EVENT);
  const sso = useWindowEventSeen(SSO_REQUIRED_EVENT);
  return (
    <>
      {mfa ? <MfaStepUpPrompt /> : null}
      {sso ? <SsoRequiredPrompt /> : null}
    </>
  );
}
