'use client';

import { type FeatureFlagKey, type KortixProject, updateFeatureFlag } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { errorToast } from '../../primitives/toast';
import { PROJECT_ACTIONS } from '../lib/project-actions';
import { useProjectCan } from '../lib/use-project-can';

/**
 * Turns one workspace feature on from the place that needs it, for a viewer
 * who may change the workspace's settings. `allowed` is false for everyone
 * else, and on a server without the feature.
 */
export function useTurnOnFeature(projectId: string, key: FeatureFlagKey) {
  const queryClient = useQueryClient();
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE).allowed === true;
  const features = queryClient.getQueryData<KortixProject>(qk.project.summary(projectId))?.experimental_features;
  const available = features?.find((feature) => feature.key === key)?.available !== false;
  const { mutate, isPending } = useMutation({
    mutationFn: () => updateFeatureFlag(projectId, key, true),
    onSuccess: (updated) => {
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      void queryClient.invalidateQueries({ queryKey: qk.project.scope(projectId) });
      // The email and phone reads answered for a workspace without the channel.
      void queryClient.invalidateQueries({ queryKey: ['channels'] });
    },
    onError: (error: Error) => errorToast(error.message),
  });
  return { allowed: canWrite && available, turnOn: mutate, pending: isPending };
}
