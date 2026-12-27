'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useAuth } from '@/features/providers/auth-provider';
import { AccountTopBar } from '@/features/workspace/account-top-bar';
import { useTranslations } from '@/i18n/use-translations';
import { performSignOut } from '@/lib/auth/perform-sign-out';
import { useSignedOutRedirect } from '@/lib/auth/use-signed-out-redirect';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';

import type { AccountOnlyTab } from './settings-door-href';
import { WorkspacePersonalPane } from './workspace-personal-pane';

const TABS: readonly AccountOnlyTab[] = ['profile', 'security'];

/**
 * The person's own account while they have no workspace: Profile (with account
 * deletion) and Security, under the top bar `/workspaces` has. With a workspace
 * the same two panes are its settings page's Account.
 */
export function AccountOnlySettings({ tab }: { tab: AccountOnlyTab }) {
  const t = useTranslations('settings.rail.items');
  const tNew = useTranslations('newWorkspace');
  const router = useRouter();
  const { user } = useAuth();
  // Never cleared: the document is replaced, not re-rendered.
  const [signingOut, setSigningOut] = useState(false);

  useSignedOutRedirect();

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-2xl flex-col gap-8 px-4 py-20 sm:px-6">
      <AccountTopBar
        email={user?.email ?? null}
        name={user?.user_metadata?.name}
        avatarUrl={user?.user_metadata?.avatar_url}
        signingOut={signingOut}
        onLogOut={() => {
          setSigningOut(true);
          void performSignOut();
        }}
        back={{ href: '/workspaces', label: tNew('actions.back') }}
      />
      <Tabs value={tab} onValueChange={(next) => router.replace(`/settings/${next}`)}>
        <TabsList type="underline" size="sm">
          {TABS.map((key) => (
            <TabsTrigger key={key} value={key}>
              {t(`${key}.label`)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <WorkspacePersonalPane tab={tab} accountId={undefined} />
    </main>
  );
}
