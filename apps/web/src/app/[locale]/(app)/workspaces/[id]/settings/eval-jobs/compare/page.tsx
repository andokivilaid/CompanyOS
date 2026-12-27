'use client';

import { useParams, useSearchParams } from 'next/navigation';

import { EvalCompareView } from '@kortix/ui/customize/evals/eval-compare-view';

/** /workspaces/[id]/settings/eval-jobs/compare?jobs=<a>,<b> — jobs side by side, the first the baseline. */
export default function ProjectAdminEvalComparePage() {
  const { id: projectId } = useParams<{ id: string }>();
  const jobs = (useSearchParams().get('jobs') ?? '').split(',').filter(Boolean);
  return <EvalCompareView key={jobs.join(',')} projectId={projectId} jobIds={jobs} />;
}
