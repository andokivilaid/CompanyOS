'use client';

import { getReviewPolicy, PROJECT_ACTIONS, REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom, updateFeatureFlag, updateReviewPolicy } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';

import { useTranslations } from '../../i18n';
import { useProjectCan, useProjectCans } from '../../internal/lib/use-project-can';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';

/**
 * Dismiss old changes on its own: the workspace's review policy, set where a
 * person dismisses them by hand. People are reminded first, and Reopen brings
 * a change back. Renders nothing for a viewer who may not set it.
 */
export function AutoDismissRow({ projectId, days }: { projectId: string; days: number }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const id = useId();
  const client = useQueryClient();
  const flag = useFeatureFlag(projectId, 'review_automation');
  const maySet = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE).allowed === true;
  const mayMerge = changeRequestControlsFrom(useProjectCans(projectId, REVIEW_CONTROL_ACTIONS)).canMerge;
  const shown = maySet && mayMerge && !flag.isLoading;
  const policy = useQuery({
    queryKey: qk.project.reviewPolicy(projectId),
    queryFn: () => getReviewPolicy(projectId),
    enabled: shown,
    ...contract('inventory'),
  });
  const on = flag.enabled && policy.data?.stale_dismiss_days === days;

  const set = useMutation({
    mutationFn: async (next: boolean) => {
      // The days first: the job never runs on a number the person did not pick.
      const saved = await updateReviewPolicy(projectId, { stale_dismiss_days: next ? days : null });
      if (next && !flag.enabled) {
        const project = await updateFeatureFlag(projectId, 'review_automation', true);
        client.setQueryData(qk.project.summary(projectId), project);
      }
      return saved;
    },
    onSuccess: (saved) => client.setQueryData(qk.project.reviewPolicy(projectId), saved),
    onError: () => errorToast(t('old.autoFailed')),
    onSettled: () => void client.invalidateQueries({ queryKey: qk.project.scope(projectId) }),
  });

  if (!shown || !policy.data) return null;
  return (
    <div className="border-border flex items-center justify-between gap-4 border-t pt-3">
      <label htmlFor={id} className="min-w-0">
        <span className="block text-sm">{t('old.auto', { count: days })}</span>
        <span className="text-muted-foreground block text-xs">{t('old.autoHint')}</span>
      </label>
      <Switch
        id={id}
        data-testid="review-auto-dismiss"
        checked={set.isPending ? set.variables : on}
        disabled={set.isPending}
        onCheckedChange={(next) => set.mutate(next)}
      />
    </div>
  );
}
