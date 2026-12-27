'use client';

import { redirect, useParams } from 'next/navigation';
import type { ReactNode } from 'react';

import { useUiHostConfig } from '@kortix/ui';
import { useTranslations } from '@/i18n/use-translations';
import { FeatureGateScreen } from '@kortix/ui/customize/shared/feature-gate-screen';
import { useFeatureFlag } from '@kortix/sdk/react';

import { GoalsPageSkeleton } from '@/features/workspace/goals/goals-skeleton';

/**
 * /workspaces/[id]/goals* — the project's goals. It exists only with the
 * project's `goals` flag on: off, a deep link shows only that the flag is off,
 * and no goal data loads.
 */
export default function ProjectGoalsLayout({ children }: { children: ReactNode }) {
  const { id, goalId } = useParams<{ id: string; goalId?: string }>();
  const t = useTranslations('goals');
  const { standaloneGoalsEnabled } = useUiHostConfig();
  const hidden = !goalId && !standaloneGoalsEnabled;
  const goals = useFeatureFlag(hidden ? null : id, 'goals');
  if (hidden) redirect(`/workspaces/${id}`);

  // The list keeps its skeleton while the flag loads; a goal's page draws its own.
  if (goals.isLoading) return goalId ? null : <GoalsPageSkeleton />;
  if (!goals.enabled) {
    return (
      <div className="mx-auto w-full max-w-3xl p-4">
        <FeatureGateScreen featureKey="goals" featureName={t('title')} description={t('gateDescription')} />
      </div>
    );
  }
  return <>{children}</>;
}
