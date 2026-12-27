'use client';

/**
 * `/settings` and `/settings/<tab>`: the id-free address of settings. It is a
 * redirect, not a page: `settingsDoor` picks the workspace and this forwards to
 * `/workspaces/<id>/settings/<page>`. A person with no workspace yet gets their
 * Profile and Security on a plain account page (`account-only-settings.tsx`).
 */

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { RouteLoadingFallback } from '@/components/common/route-loading';
import { useAuth } from '@/features/providers/auth-provider';
import { ProjectSelector } from '@/features/workspace/project-selector/project-selector';
import { useEnsureSelectedAccount } from '@/hooks/account/use-ensure-selected-account';
import { useTranslations } from '@/i18n/use-translations';
import { Button } from '@kortix/ui/button';
import { ErrorState } from '@kortix/ui/error-state';
import { readLastProjectId } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { ACCOUNT_PANEL_PARAM } from '@kortix/ui/internal/stores/account-panel-store';
import { isOpenableRow } from '@kortix/ui/workspace/project-selector/project-selector-model';
import { useWorkspaceList } from '@kortix/ui/workspace/sidebar/use-workspace-list';

import { AccountOnlySettings } from './account-only-settings';
import { settingsDoor, withIncoming } from './settings-door-href';
import { useSettingsAccountId } from './use-settings-account-id';

export function SettingsDoor({ segment }: { segment?: string }) {
  const router = useRouter();
  const t = useTranslations('common');
  const { user, isLoading: authLoading } = useAuth();
  useEnsureSelectedAccount();
  const selectedAccountId = useSettingsAccountId();
  const list = useWorkspaceList({ retry: 3 });

  const failed = list.failed || list.accountsQuery.isError;
  const ready = !authLoading && !failed && !list.loading && !list.accountsQuery.isPending;
  // A persisted selection may belong to an account this person left.
  const accounts = list.accountsQuery.data ?? [];
  const accountId = (accounts.find((a) => a.account_id === selectedAccountId) ?? accounts[0])?.account_id;
  const decision = ready
    ? settingsDoor({
        segment,
        rememberedId: readLastProjectId(user?.id),
        workspaceIds: list.rows.filter(isOpenableRow).map((row) => row.workspaceId),
        accountId,
      })
    : null;
  const href = decision?.kind === 'go' ? decision.href : null;

  // A soft navigation can be dropped (a newer navigation takes its place). This
  // page shows only a loader while it redirects, so it sends the same
  // destination again until it unmounts, as `/workspaces/start` does.
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    if (!href) return;
    const { search, hash } = window.location;
    // An account link (`?accountId=`) is the account router's to forward.
    if (new URLSearchParams(search).has(ACCOUNT_PANEL_PARAM)) return;
    router.replace(withIncoming(href, search, hash));
    const timer = setTimeout(() => setNudge((n) => n + 1), 3000);
    return () => clearTimeout(timer);
  }, [href, nudge, router]);

  if (failed) {
    return <ErrorState title={t('error')} action={<Button onClick={() => list.retry()}>{t('retry')}</Button>} />;
  }
  if (decision?.kind === 'choose-computer') return <ProjectSelector connectComputer />;
  if (decision?.kind === 'account') return <AccountOnlySettings tab={decision.tab} />;
  return <RouteLoadingFallback />;
}
