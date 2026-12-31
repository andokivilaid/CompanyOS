import * as React from 'react';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { BillingPage } from '@/components/settings/BillingPage';

export default function BillingScreen() {
  const router = useRouter();
  // The account screen passes the account it shows; other entry points use the active account.
  const { accountId } = useLocalSearchParams<{ accountId?: string }>();

  const handleClose = React.useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/'); // the last project (app/index.tsx), never the list
    }
  }, [router]);

  // Plans opens on top of Billing, so Go back on Plans returns here.
  const openPlans = React.useCallback(() => router.push('/plans'), [router]);

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <BillingPage visible={true} accountId={accountId || undefined} onClose={handleClose} onChangePlan={openPlans} />
    </>
  );
}
