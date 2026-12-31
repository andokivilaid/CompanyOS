/**
 * Workspace billing and admin (web parity: app/accounts/[id]/page.tsx). The
 * route keeps its `accounts/[id]` path; the account is the workspace's
 * billing and people side (Workspaces ux.md §4). Mobile does not maintain
 * settings parity with web (COR-120): this screen is a small plan + web
 * handoff, not a rebuild of the web admin tabs. See apps/mobile/design.md
 * → Account page and account screens.
 *
 * Native back header titled with the workspace name, one Billing row (plan ·
 * balance as its value, opens `/billing` for this account), then "On
 * kortix.com" — Members, Git, Audit log — each opening the matching web tab
 * in the in-app browser. Git and Audit log are hidden when the signed-in
 * user lacks the same capability the old tabs gated on.
 */

import * as React from 'react';
import { View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { formatUsdAsCredits } from '@kortix/shared';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { SettingsHeader, SettingsPage } from '@/components/kortix/settings-list';
import { useEffectiveAccountCaps } from '@/components/accounts/account-shared';
import { useAuthContext, useLanguage } from '@/contexts';
import { useAccountState } from '@/lib/billing';
import { AccountManagement } from '@/components/accounts/account-management';
import { haptics } from '@/lib/haptics';

export default function AccountDetailScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const accountId = params.id;
  const { t } = useLanguage();
  const { user } = useAuthContext();

  const { accountQuery, account } = useEffectiveAccountCaps(accountId ?? null, user?.id ?? null);

  const accountStateQuery = useAccountState({
    accountId,
    enabled: !!accountId,
  });
  const planName = accountStateQuery.data?.plan?.label ?? '';
  const creditsTotal = accountStateQuery.data?.credits?.total;
  // "Team · 1,240 credits": the plan and the balance in one value.
  const billingSummary =
    [planName, creditsTotal != null ? `${formatUsdAsCredits(creditsTotal)} credits` : '']
      .filter(Boolean)
      .join(' · ') || undefined;

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={{ headerShown: false }} />
      <SettingsHeader title={account?.name ?? t('account.workspace', 'Workspace')} />

      {accountQuery.isError ? (
        <View className="flex-1 items-center justify-center gap-4 px-6">
          <Text variant="muted" className="text-center">
            {(accountQuery.error as Error)?.message || t('workspace.loadOneFailed', "Could not load this workspace.")}
          </Text>
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              void accountQuery.refetch();
            }}>
            <Text>{t('common.retry', 'Try again')}</Text>
          </Button>
        </View>
      ) : !!accountId && accountQuery.isLoading ? (
        <View className="items-center py-16">
          <KortixLoader />
        </View>
      ) : !account ? (
        <View className="flex-1 items-center justify-center gap-4 px-6">
          <Text variant="muted" className="text-center">
            {t('workspace.notFound', 'Workspace not found.')}
          </Text>
        </View>
      ) : (
        <SettingsPage>
          <AccountManagement accountId={accountId} billingSummary={billingSummary} />
        </SettingsPage>
      )}
    </View>
  );
}
