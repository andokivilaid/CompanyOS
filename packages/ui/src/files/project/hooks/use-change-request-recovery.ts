'use client';

import { uiRoutes } from '../../../lib/routes';
import { errorToast, successToast } from '../../../primitives/toast';
import { useProjectContext } from '../context';
import { recoverChangeRequest } from '@kortix/sdk';
import { prefetchSessionStart, qk } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from '../../../i18n';
import { useUiRouter } from '../../../providers/ui-provider';
import { useCallback, useRef, useState } from 'react';
import { randomUUID } from '../../../internal/lib/utils/random-uuid';
import {
  type ChangeRequestRecoveryBlocker,
  type ChangeRequestRecoveryTarget,
} from '../change-request-recovery';

export function useChangeRequestRecovery() {
  const tV2 = useTranslations('hardcodedUi.reviewV2');
  const tFailure = useTranslations('hardcodedUi.mergeFailure');
  const projectId = useProjectContext()?.projectId ?? '';
  const queryClient = useQueryClient();
  const router = useUiRouter();
  const [startingCrId, setStartingCrId] = useState<string | null>(null);
  // A ref, not the state above: a toast's Try again runs a callback of an earlier render.
  const busyRef = useRef(false);
  // The attempt of each change until it succeeds: a retry repeats it, so the agent gets one request.
  const attemptsRef = useRef(new Map<string, string>());

  const startRecovery = useCallback(
    async function start(
      target: ChangeRequestRecoveryTarget,
      blocker: ChangeRequestRecoveryBlocker,
      onNavigate?: () => void,
      /** Send the prompt and stay here: a toast links to the session instead. */
      stay?: boolean,
    ): Promise<void> {
      if (!projectId || busyRef.current) return;

      busyRef.current = true;
      setStartingCrId(target.crId);
      const attemptId = attemptsRef.current.get(target.crId) ?? randomUUID();
      attemptsRef.current.set(target.crId, attemptId);
      try {
        const sessionId = await recoverChangeRequest(projectId, target, blocker, { attemptId });
        attemptsRef.current.delete(target.crId);
        const href = uiRoutes().session(projectId, sessionId);
        prefetchSessionStart(queryClient, projectId, sessionId);
        queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
        if (stay) {
          successToast(tV2('composer.sent'), {
            actions: [{ label: tV2('composer.openSession'), onClick: () => { onNavigate?.(); router.push(href); } }],
          });
        } else {
          onNavigate?.();
          router.push(href);
        }
      } catch (error) {
        errorToast(tFailure('recoveryFailed'), {
          description: error instanceof Error ? error.message : undefined,
          entity: { label: `#${target.number} ${target.title}` },
          actions: [{ label: tFailure('action.tryAgain'), onClick: () => void start(target, blocker, onNavigate, stay) }],
        });
      } finally {
        busyRef.current = false;
        setStartingCrId(null);
      }
    },
    [projectId, queryClient, router, tFailure, tV2],
  );

  return { startRecovery, startingCrId };
}
