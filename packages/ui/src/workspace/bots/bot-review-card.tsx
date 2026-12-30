'use client';

import { getProject, type NeedsYouItem } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useMemo, useState } from 'react';

import { ProjectFilesProvider } from '../../files/project/context';
import { openChangeRequestHere } from '../../internal/stores/change-request-store';
import { UndoMergeHost } from '../../session/prompts/session-change-request-prompt';
import { useReviewCardStore } from '../../session/prompts/review-card-store';
import { SessionReviewPrompt } from '../../session/prompts/session-review-prompt';
import { finishedWork, reviewOfItem } from './bot-ask-plan';

const ChangeRequestOverPage = lazy(() => import('../workspace-change-request').then((m) => ({ default: m.ChangeRequestOverPage })));

/**
 * What an Agent finished and waits on the person for, at the end of its chat:
 * the card the session page draws. `items`: the part of `BotAskPlan.work` that asks now (`useAskingReviews`).
 */
export function BotReviewCard({ projectId, items }: { projectId: string; items: readonly NeedsYouItem[] }) {
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const branch = project.data?.default_branch;
  const { outputs, requests } = useMemo(() => finishedWork(items), [items]);
  const hide = useReviewCardStore((state) => state.hide);
  // A host with no workspace shell around the chat opens the change itself.
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <ProjectFilesProvider value={{ projectId, ref: branch ?? 'main', defaultBranch: branch }}>
      {/* Above the card: Undo merge asks after the card left. */}
      <UndoMergeHost>
        {outputs.length + requests.length > 0 ? (
          <SessionReviewPrompt
            projectId={projectId}
            outputs={outputs}
            requests={requests}
            onOpenChange={(crId) => {
              if (!openChangeRequestHere(projectId, crId)) setOpenId(crId);
            }}
            onHide={() => hide(items.map(reviewOfItem))}
          />
        ) : null}
      </UndoMergeHost>
      {openId ? (
        <Suspense fallback={null}>
          <ChangeRequestOverPage projectId={projectId} crId={openId} onChange={setOpenId} />
        </Suspense>
      ) : null}
    </ProjectFilesProvider>
  );
}
