'use client';

import { useTranslations } from '@/i18n/use-translations';
import { useSignedOutRedirect } from '@/lib/auth/use-signed-out-redirect';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { DesktopCloseButton } from '@/components/desktop/desktop-close-button';
import { useAuth } from '@/features/providers/auth-provider';
import { AccountTopBar } from '@/features/workspace/account-top-bar';
import { performSignOut } from '@/lib/auth/perform-sign-out';
import { WorkspaceCreateForm } from './workspace-create-form';

/**
 * `/workspaces/new`: the shared create form (`WorkspaceCreateForm`) in one
 * centered column, no card. A user must never be trapped here: the web row
 * links back to `/workspaces`, the desktop shell shows its close button, and
 * Log out stays in the account menu.
 */
export function NewWorkspacePage() {
  const t = useTranslations('newWorkspace');
  const { user } = useAuth();
  const router = useRouter();
  // Never cleared: the document is replaced, not re-rendered.
  const [signingOut, setSigningOut] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useSignedOutRedirect();

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-md flex-col justify-center gap-6 px-6 py-16">
      {/* No `relative` on <main> on purpose: with no positioned ancestor in
          this tree, the bar's `absolute` resolves against the initial
          containing block — the true viewport edges — rather than the centered
          max-w-md column. `performSignOut`, not a bare `signOut()`: that
          neither awaited nor navigated, and left the user on the form. */}
      <AccountTopBar
        email={user?.email ?? null}
        name={user?.user_metadata?.name}
        avatarUrl={user?.user_metadata?.avatar_url}
        signingOut={signingOut}
        onLogOut={() => {
          setSigningOut(true);
          void performSignOut();
        }}
        // While the create is in flight both escapes are withheld (KRTX-4551):
        // a customer who leaves mid-create lands on a list without the
        // workspace and can resubmit, and the handoff is the only thing to
        // look at while the wait runs. The pill returns the moment the create
        // resolves or fails; Log out stays reachable in the account menu.
        back={submitting ? undefined : { href: '/workspaces', label: t('actions.back') }}
        // Desktop only. The shell has no browser toolbar, so without this the
        // account menu was the only way off this page there. `replace`, not
        // `push`: `/workspaces/new` is where the user left, not somewhere to return to.
        trailing={
          submitting ? null : <DesktopCloseButton onClose={() => router.replace('/workspaces')} />
        }
      />
      <WorkspaceCreateForm onSubmittingChange={setSubmitting} />
    </main>
  );
}
