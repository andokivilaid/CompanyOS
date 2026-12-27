'use client';

import { type AccountSecretResource, completeWorkspaceProviderOAuth, connectionLabelOwnerName, connectionSharing, startWorkspaceProviderOAuth } from '@kortix/sdk';
import { refreshProjectProviderState } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from '../../../i18n';
import { ProviderLogo } from '../../../internal/lib/provider-branding';
import { Button } from '../../../primitives/button';
import { successToast } from '../../../primitives/toast';
import { useUiViewer } from '../../../providers/ui-provider';
import { ClaudeCodeStep } from './claude-code-step';

type Reconnect = Pick<AccountSecretResource, 'secret_id' | 'label'>;

/**
 * One Google AI Ultra plan sign-in at a time: a new connection, or a login
 * Google revoked signed in again in place (`reconnect`, the same resource, so
 * its label, access and session selections stay). The API returns Google's
 * consent page; after the approval Google opens a loopback address that does
 * not load, and the member pastes that address back.
 */
export function useGoogleUltraSignIn(projectId: string) {
  const t = useTranslations('googleAiUltra');
  const viewer = useUiViewer();
  const queryClient = useQueryClient();
  const [flow, setFlow] = useState<{ id: string; url: string | null; reconnect: Reconnect | null } | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (reconnect: Reconnect | null = null) => {
    setError(null);
    setFlow({ id: '', url: null, reconnect });
    // Open the tab inside the click, so a popup blocker lets it through.
    const popup = window.open('about:blank', '_blank');
    try {
      const name = connectionLabelOwnerName(viewer && { email: viewer.email, user_metadata: viewer.metadata });
      const started = await startWorkspaceProviderOAuth(projectId, 'google', reconnect ? { resourceId: reconnect.secret_id } : {
        resourceLabel: name ? t('defaultLabel', { name }) : t('title'),
        sharing: connectionSharing('private', [], viewer?.id),
      });
      setFlow({ id: started.flow_id, url: started.verification_url, reconnect });
      if (popup && !popup.closed) popup.location.href = started.verification_url;
    } catch (err) {
      popup?.close();
      setFlow(null);
      setError(err instanceof Error && err.message ? err.message : t('startError'));
    }
  };

  const complete = async (callbackUrl: string) => {
    if (!flow?.id) return;
    setChecking(true);
    try {
      const result = await completeWorkspaceProviderOAuth(projectId, 'google', { flowId: flow.id, callbackUrl });
      if (result.status === 'success') {
        successToast(t('connected'));
        await queryClient.invalidateQueries({ queryKey: ['account-secret-resources'] });
        refreshProjectProviderState(queryClient, projectId);
        setFlow(null);
      } else {
        // A refused or expired sign-in stores nothing: the next try starts over.
        setFlow(null);
        setError(result.status === 'failed' ? result.error : t('expired'));
      }
    } catch (err) {
      setFlow(null);
      setError(err instanceof Error && err.message ? err.message : t('startError'));
    } finally {
      setChecking(false);
    }
  };

  return { flow, checking, error, start, complete, cancel: () => setFlow(null) };
}

/**
 * Sign in with a personal Google AI Ultra plan (Providers → Google, flag
 * `google_ai_ultra`). The login becomes one of the member's own Google
 * connections, listed with the Gemini keys below this card, which offers
 * Reconnect on a login Google revoked (`useGoogleUltraSignIn().start`).
 */
export function GoogleUltraSignIn({ signIn }: { signIn: ReturnType<typeof useGoogleUltraSignIn> }) {
  const t = useTranslations('googleAiUltra');
  const tPooled = useTranslations('pooledSecrets');
  const { flow, checking, error } = signIn;

  return (
    <section className="bg-popover space-y-3 rounded-lg border px-4 py-4" aria-label={t('title')}>
      <div className="flex items-start gap-3">
        <ProviderLogo providerID="google" name="Google" size="default" />
        <div className="min-w-0 flex-1">
          <p className="text-foreground text-sm font-medium">{flow?.reconnect ? tPooled('reconnectTitle', { label: flow.reconnect.label }) : t('title')}</p>
          <p className="text-muted-foreground mt-0.5 text-xs leading-5 text-pretty">{t('description')}</p>
        </div>
      </div>
      {error ? <p role="alert" className="text-destructive text-sm">{error}</p> : null}
      {flow ? (
        <>
          <ClaudeCodeStep copy="googleAiUltra" url={flow.url} checking={checking} onSubmit={(address) => void signIn.complete(address)} />
          <Button variant="ghost" size="sm" disabled={checking} onClick={signIn.cancel}>{t('cancel')}</Button>
        </>
      ) : (
        <Button className="w-full" onClick={() => void signIn.start()}>{t('signIn')}</Button>
      )}
    </section>
  );
}
